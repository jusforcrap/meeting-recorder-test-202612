// Turns per-snippet ASR words + per-snippet speaker turns/embeddings into a speaker-attributed transcript.
// Pure core (buildTranscript) + IndexedDB wrapper (rebuildSession). Used by the pipeline worker and the UI.
import { clusterLarge, mergeSmallClusters, centroids, cosine, l2norm } from '../../src/lib/cluster.js';
import { get, put, del, bySession } from './db.js';

const turnKey = (snippetId, t) => `${snippetId}|${t.window}|${t.local}`;

/**
 * @param snippets  [{id, index, wallStart}] saved snippets in order
 * @param transcripts Map snippetId -> {words:[{word,start,end}] | segments:[{text,start,end}], text}
 * @param diars Map snippetId -> {turns:[{start,end,local,window}], items:[{window,local,weight,emb}]}
 * @param opts {threshold, minSec, maxSpeakers, prevSpeakers:[{id,emb,name}], profiles:[{name,emb}], overrides:{turnKey|snippetId:spkId}, merges:{from:to}}
 * Returns {speakers:[{id,name,emb,sec,sample}], blocks:[{start,end,speakerId,text,keys[],snippetIds[]}]}
 */
export function buildTranscript(snippets, transcripts, diars, opts = {}) {
  const { threshold = 0.43, minSec = 8, maxSpeakers = 0, prevSpeakers = [], profiles = [], overrides = {}, merges = {} } = opts;
  // 1. cluster every embedding of the session
  const items = [];
  for (const s of snippets) for (const it of diars.get(s.id)?.items || []) items.push({ ...it, key: turnKey(s.id, it), snippetId: s.id });
  let labels = items.length ? clusterLarge(items, threshold, maxSpeakers) : [];
  if (items.length) labels = mergeSmallClusters(items, labels, minSec);
  const cents = items.length ? centroids(items, labels) : [];
  const secs = cents.map(() => 0); items.forEach((it, i) => (secs[labels[i]] += it.weight || 0));
  // 2. stable ids: reuse ids of previous speakers with matching voices; name from voice samples
  const ids = new Array(cents.length).fill(null), used = new Set();
  const pairs = []; cents.forEach((c, ci) => prevSpeakers.forEach((p, pi) => p.emb && pairs.push([cosine(c, p.emb), ci, pi])));
  pairs.sort((a, b) => b[0] - a[0]);
  for (const [sim, ci, pi] of pairs) { if (sim < 0.5) break; if (ids[ci] || used.has(prevSpeakers[pi].id)) continue; ids[ci] = prevSpeakers[pi].id; used.add(ids[ci]); }
  let next = 1; const taken = new Set([...prevSpeakers.map((p) => p.id), ...ids.filter(Boolean)]);
  const order = cents.map((_, i) => i).sort((a, b) => secs[b] - secs[a]);
  for (const ci of order) if (!ids[ci]) { while (taken.has('S' + next)) next++; ids[ci] = 'S' + next; taken.add(ids[ci]); }
  const names = {};
  for (const p of prevSpeakers) if (p.name) names[p.id] = p.name;
  const pp = []; cents.forEach((c, ci) => profiles.forEach((p, pi) => pp.push([cosine(c, p.emb), ci, pi])));
  pp.sort((a, b) => b[0] - a[0]); const usedP = new Set(), doneC = new Set();
  for (const [sim, ci, pi] of pp) { if (sim < 0.45) break; if (doneC.has(ci) || usedP.has(pi)) continue; if (!names[ids[ci]]) names[ids[ci]] = profiles[pi].name; doneC.add(ci); usedP.add(pi); }
  const resolve = (id) => { let x = id, n = 0; while (merges[x] && n++ < 20) x = merges[x]; return x; };
  // 3. speaker for every local turn
  const keySpk = new Map(items.map((it, i) => [it.key, ids[labels[i]]]));
  const turnsBySnippet = new Map();
  for (const s of snippets) {
    const d = diars.get(s.id); if (!d) continue;
    const ts = d.turns.map((t) => ({ ...t, key: turnKey(s.id, t) }));
    for (const t of ts) {
      let spk = keySpk.get(t.key);
      if (!spk) { // short turn without its own embedding: nearest labelled turn in this snippet, else previous snippet's
        let bd = Infinity; for (const u of ts) { const k = keySpk.get(u.key); if (!k) continue; const dd = Math.abs(u.start + u.end - t.start - t.end); if (dd < bd) { bd = dd; spk = k; } }
      }
      t.speaker = resolve(overrides[t.key] || spk || 'S?');
    }
    turnsBySnippet.set(s.id, ts);
  }
  // 4. words -> turns -> blocks
  const blocks = [];
  for (const s of snippets) {
    const tr = transcripts.get(s.id); if (!tr) continue;
    const units = tr.words?.length ? tr.words.map((w) => ({ text: w.word, start: w.start, end: w.end })) : (tr.segments?.length ? tr.segments.map((g) => ({ text: g.text, start: g.start, end: g.end })) : [{ text: tr.text || '', start: 0, end: (s.durationMs || 0) / 1000 }]);
    const ts = turnsBySnippet.get(s.id);
    for (const u of units) {
      if (!u.text?.trim()) continue;
      let spk = null, key = `${s.id}|x`;
      if (ts?.length) {
        let bo = -Infinity, bt = null; const mid = (u.start + u.end) / 2;
        for (const t of ts) { const o = Math.min(u.end, t.end) - Math.max(u.start, t.start); const sc = o > 0 ? o : -Math.min(Math.abs(mid - t.start), Math.abs(mid - t.end)); if (sc > bo) { bo = sc; bt = t; } }
        spk = bt.speaker; key = bt.key;
      }
      spk = resolve(overrides[key] || overrides[s.id] || spk || (ts ? 'S?' : 'pending'));
      const start = s.wallStart + u.start * 1000, end = s.wallStart + u.end * 1000;
      const last = blocks[blocks.length - 1];
      if (last && last.speakerId === spk && start - last.end < 3000) { last.text += ' ' + u.text.trim(); last.end = end; if (!last.keys.includes(key)) last.keys.push(key); if (!last.snippetIds.includes(s.id)) last.snippetIds.push(s.id); }
      else blocks.push({ start, end, speakerId: spk, text: u.text.trim(), keys: [key], snippetIds: [s.id] });
    }
  }
  // 5. speaker list with a sample clip (longest turn, 2–8 s)
  const speakers = [];
  const byId = new Map();
  cents.forEach((c, ci) => { const id = resolve(ids[ci]); const cur = byId.get(id); if (cur) { cur.sec += secs[ci]; } else byId.set(id, { id, name: names[id] || names[ids[ci]] || '', emb: c, sec: secs[ci] }); });
  for (const [sid, ts] of turnsBySnippet) for (const t of ts) {
    const sp = byId.get(t.speaker); if (!sp) continue;
    const len = Math.min(8, t.end - t.start);
    if (len >= 1.5 && (!sp.sample || len > sp.sample.end - sp.sample.start)) sp.sample = { snippetId: sid, start: t.start, end: t.start + len };
  }
  for (const p of prevSpeakers) if (p.name && !byId.has(p.id) && Object.values(merges).every((v) => v !== p.id)) byId.set(p.id, { ...p, sec: 0 }); // keep named speakers even if currently empty
  speakers.push(...[...byId.values()].sort((a, b) => b.sec - a.sec));
  return { speakers, blocks };
}

/** Rebuild a session's speakers + blocks from IndexedDB. Returns {speakers, blocks}. */
export async function rebuildSession(sessionId, { final = false } = {}) {
  const sess = await get('sessions', sessionId); if (!sess) return null;
  const snippets = (await bySession('snippets', sessionId)).filter((s) => s.status === 'saved').sort((a, b) => a.index - b.index);
  const transcripts = new Map((await bySession('transcripts', sessionId)).map((t) => [t.snippetId, t]));
  const diars = new Map((await bySession('diar', sessionId)).map((d) => [d.snippetId, d]));
  const prev = await bySession('speakers', sessionId);
  const profiles = [];
  for (const pid of sess.participants?.filter((p) => p.profileId).map((p) => p.profileId) || []) { const pr = await get('profiles', pid); if (pr) profiles.push(pr); }
  const s = sess.speakerSettings || {};
  const { speakers, blocks } = buildTranscript(snippets, transcripts, diars, {
    threshold: s.threshold ?? 0.43, minSec: final ? (s.minSec ?? 8) : Math.min(4, s.minSec ?? 8), maxSpeakers: sess.participants?.length || 0,
    prevSpeakers: prev, profiles, overrides: sess.overrides || {}, merges: sess.merges || {},
  });
  // persist: replace speaker set (names kept via ids)
  for (const p of prev) if (!speakers.find((x) => x.id === p.id)) await del('speakers', p.pk);
  for (const sp of speakers) await put('speakers', { ...sp, sessionId, pk: `${sessionId}:${sp.id}` });
  await put('blocks', { id: sessionId, blocks, final, builtAt: Date.now(), transcribed: transcripts.size, diarized: diars.size, total: snippets.length });
  return { speakers, blocks };
}
