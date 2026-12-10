// T3: on-device speaker detection – speed, sustained load (heat/battery), accuracy, enrollment, and end-to-end transcript.
import { h, download, pct, verdict, fmtDur, fmtBytes, statBox } from '../ui.js';
import { all, put, kv } from '../lib/db.js';
import { getSettings } from '../settings.js';
import { agglomerative, centroids, matchEnrolled, mergeSmallClusters } from '../lib/cluster.js';
import { der, parseTurns } from '../lib/metrics.js';
import { assignWords, wordsToBlocks, exportTxt, exportMd, exportJson, fmtClock } from '../lib/assemble.js';
import { loadSessionAudio, decodeFileTo16k } from '../lib/session-audio.js';
import { MODES, runMode } from './transcribe.js';

const BASE = new URL('./', location.href).href;
const COLORS = ['#4e79a7', '#f28e2b', '#59a14f', '#e15759', '#b07aa1', '#76b7b2', '#edc948', '#ff9da7', '#9c755f', '#bab0ac'];
let W = null, loaded = false;
function worker() {
  if (!W) W = new Worker(new URL('../workers/diarize.worker.js', import.meta.url), { type: 'module' });
  return W;
}
function call(msg, onProgress) {
  return new Promise((res, rej) => {
    const w = worker();
    w.onmessage = (e) => { const d = e.data; if (d.type === 'error') rej(new Error(d.error)); else if (d.type === 'progress' || d.type === 'load-progress') onProgress?.(d); else res(d); };
    w.postMessage(msg);
  });
}
async function battery() { try { const b = await navigator.getBattery(); return { level: b.level, charging: b.charging }; } catch { return null; } }

/** Cluster embeddings and label every local turn. */
export function labelTurns(res, threshold, enrolled = [], { maxSpeakers = 0, minClusterSec = 8 } = {}) {
  const items = res.items;
  const labels = mergeSmallClusters(items, agglomerative(items, threshold, maxSpeakers), minClusterSec);
  const names = {};
  if (enrolled.length && items.length) for (const [ci, m] of Object.entries(matchEnrolled(centroids(items, labels), enrolled))) names['S' + (+ci + 1)] = m.name;
  const key = (w, l) => `${w}:${l}`;
  const lab = new Map(items.map((it, i) => [key(it.window, it.local), 'S' + (labels[i] + 1)]));
  const labelled = res.turns.map((t) => ({ ...t, speaker: lab.get(key(t.window, t.local)) }));
  for (const t of labelled) if (!t.speaker) { // short turn without its own embedding: borrow nearest labelled turn
    let best = null, bd = Infinity;
    for (const u of labelled) if (u.speaker && !u.borrowed) { const d = Math.abs((u.start + u.end) / 2 - (t.start + t.end) / 2); if (d < bd) { bd = d; best = u.speaker; } }
    t.speaker = best || 'S?'; t.borrowed = true;
  }
  // merge adjacent same-speaker turns
  const merged = [];
  for (const t of labelled.sort((a, b) => a.start - b.start)) {
    const m = merged.findLast((x) => x.speaker === t.speaker);
    if (m && t.start - m.end <= 0.5 && t.start >= m.start) m.end = Math.max(m.end, t.end); else merged.push({ start: t.start, end: t.end, speaker: t.speaker });
  }
  return { turns: merged.sort((a, b) => a.start - b.start), speakers: [...new Set(labels)].length, names };
}

export async function render() {
  const settings = await getSettings();
  let audio = null, audioName = '', last = null, lastLabel = null, transcript = null;
  const st = { threshold: 0.5, minEmbSec: 1.0, dtype: 'fp32', threads: crossOriginIsolated ? Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)) : 1, sustainMin: 20, e2eMode: 'v3-hi-prompt', maxSpeakers: 0, minClusterSec: 8 };
  const enrolled = (await kv.get('voiceProfiles')) || [];
  const logBox = h('pre', {}); const log = (m) => { logBox.textContent += m + '\n'; logBox.scrollTop = 1e9; };
  const info = h('span', { class: 'mut' }, 'No audio loaded'); const out = h('div'); const enrollBox = h('div');
  const ref = h('textarea', { placeholder: 'Optional reference speaker turns, one per line: "start end name" in seconds or mm:ss, e.g.\n0:00 0:14 Rahul\n0:14 0:31 Priya   (RTTM also accepted)' });
  const sessSel = h('select', {}, h('option', { value: '' }, '— or use a T1 recorded session —'));
  (await all('sessions')).filter((s) => s.kind === 'record').forEach((s) => sessSel.append(h('option', { value: s.id }, s.name)));
  const setAudio = (s, n) => { audio = s; audioName = n; info.textContent = `${n}: ${(s.length / 16000 / 60).toFixed(1)} min`; };
  const num = (k, label, step = 'any') => h('label', { class: 'col' }, h('span', { class: 'mut' }, label), h('input', { type: 'number', step, value: st[k], oninput: (e) => (st[k] = +e.target.value) }));

  async function ensureLoaded() {
    if (loaded) return;
    log(`Downloading/initialising models (first time ≈ 30 MB, cached afterwards). threads=${st.threads}, embedding dtype=${st.dtype}`);
    const files = {};
    const r = await call({ type: 'load', base: BASE, segModel: settings.segModel, embModel: settings.embModel, dtype: st.dtype, threads: st.threads }, (p) => { files[p.file] = p; const tot = Object.values(files).reduce((a, f) => a + (f.total || 0), 0), got = Object.values(files).reduce((a, f) => a + (f.loaded || 0), 0); info.textContent = `models ${fmtBytes(got)} / ${fmtBytes(tot)}`; });
    loaded = true; log(`Models ready in ${(r.ms / 1000).toFixed(1)} s`); info.textContent = audioName ? `${audioName}: ${(audio.length / 16000 / 60).toFixed(1)} min` : 'models ready';
  }
  async function pass(id) {
    return call({ type: 'run', samples: audio, minEmbSec: st.minEmbSec, passId: id }, (p) => (info.textContent = `pass ${id}: ${p.doneSec.toFixed(0)} / ${p.totalSec.toFixed(0)} s audio · ${(p.elapsedMs / 1000).toFixed(0)} s elapsed`));
  }
  function showResult() {
    if (!last) return;
    lastLabel = labelTurns(last, st.threshold, enrolled, { maxSpeakers: st.maxSpeakers || enrolled.length || 0, minClusterSec: st.minClusterSec });
    const r = last, rtf = r.ms / 1000 / r.audioSec;
    const refTurns = parseTurns(ref.value);
    const d = refTurns.length ? der(refTurns, lastLabel.turns) : null;
    const refSpk = new Set(refTurns.map((t) => t.speaker)).size;
    const dur = r.audioSec, spk = [...new Set(lastLabel.turns.map((t) => t.speaker))];
    const sustained = r.passes?.length > 1 ? r.passes[r.passes.length - 1].rtf / r.passes[0].rtf : null;
    const drain = r.batt0 && r.batt1 && !r.batt1.charging ? (r.batt0.level - r.batt1.level) / (r.sustainMs / 3600e3) : null;
    out.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'Result'),
      h('div', { class: 'stats' }, statBox('audio', fmtDur(dur * 1000)), statBox('processing', fmtDur(r.ms)), statBox('RTF (lower = faster)', rtf.toFixed(3)), statBox('4 h of speech would take', fmtDur(rtf * 4 * 3600e3)), statBox('segmentation / embedding', `${(r.tSeg / 1000).toFixed(0)} s / ${(r.tEmb / 1000).toFixed(0)} s`), statBox('speakers found', spk.length + (refSpk ? ` (ref ${refSpk})` : ''))),
      h('table', {}, h('tbody', {},
        h('tr', {}, h('td', {}, 'Speed: RTF ≤ 0.25 (keeps up during the meeting using < ¼ of the time)'), h('td', {}, rtf.toFixed(3)), h('td', {}, verdict(rtf <= 0.25, rtf <= 0.5))),
        h('tr', {}, h('td', {}, 'Sustained load: last pass ≤ 1.5× slower than first (no thermal throttling)'), h('td', {}, sustained ? sustained.toFixed(2) + '×' : 'run the sustained test'), h('td', {}, verdict(sustained != null && sustained <= 1.5, sustained == null))),
        h('tr', {}, h('td', {}, 'Battery during sustained load ≤ 15%/h'), h('td', {}, drain != null ? pct(drain) + '/h' : 'n/a (charging or not run)'), h('td', {}, verdict(drain != null && drain <= 0.15, drain == null))),
        h('tr', {}, h('td', {}, 'Accuracy: DER ≤ 20% (proposed target)'), h('td', {}, d ? `DER ${pct(d.der)} (miss ${pct(d.miss)}, false alarm ${pct(d.falseAlarm)}, confusion ${pct(d.confusion)})` : 'add reference turns'), h('td', {}, verdict(d && d.der <= 0.2, !d))),
        h('tr', {}, h('td', {}, 'Speaker count matches reference'), h('td', {}, refSpk ? `${spk.length} vs ${refSpk}` : '–'), h('td', {}, verdict(refSpk && spk.length === refSpk, !refSpk))),
        enrolled.length ? h('tr', {}, h('td', {}, 'Enrolled voices matched to clusters'), h('td', {}, JSON.stringify(lastLabel.names)), h('td', {}, verdict(Object.keys(lastLabel.names).length === enrolled.length, true))) : '')),
      h('label', {}, 'Clustering similarity threshold ', h('input', { type: 'range', min: 0.2, max: 0.85, step: 0.01, value: st.threshold, oninput: (e) => { st.threshold = +e.target.value; e.target.nextSibling.textContent = ' ' + st.threshold.toFixed(2); showResult(); } }), ' ' + st.threshold.toFixed(2)),
      h('div', { class: 'row' },
        h('label', {}, 'Number of participants (0 = auto) ', h('input', { type: 'number', min: 0, step: 1, value: st.maxSpeakers, onchange: (e) => { st.maxSpeakers = +e.target.value; showResult(); } })),
        h('label', {}, 'Fold speakers with less than (s) ', h('input', { type: 'number', min: 0, step: 1, value: st.minClusterSec, onchange: (e) => { st.minClusterSec = +e.target.value; showResult(); } }))),
      h('p', { class: 'mut' }, 'Move the slider to see how the speaker count and DER change. In the real app the participant count comes from the pre-meeting setup. Note the best values for the real build.'),
      timeline(lastLabel.turns, dur, spk), refTurns.length ? h('div', {}, h('span', { class: 'mut' }, 'reference:'), timeline(refTurns, dur, [...new Set(refTurns.map((t) => t.speaker))])) : '',
      r.passes ? h('details', {}, h('summary', {}, 'Sustained-load passes'), h('pre', {}, r.passes.map((p, i) => `pass ${i + 1}: RTF ${p.rtf.toFixed(3)} at +${fmtDur(p.at)}${p.batt ? ` battery ${Math.round(p.batt.level * 100)}%` : ''}`).join('\n'))) : '',
      h('button', { class: 'btn sec', onclick: () => download(`t3-speakers-${r.startedAt}.json`, JSON.stringify(exportObj(), null, 1)) }, 'Export results JSON')),
      transcript ? transcriptView() : '');
    function exportObj() {
      return { audio: audioName, settings: { ...st }, rtf, der: d, sustained, drain, passes: r.passes, speakers: spk.length, turns: lastLabel.turns, reference: ref.value, ua: navigator.userAgent, cores: navigator.hardwareConcurrency,
        raw: { audioSec: r.audioSec, ms: r.ms, turns: r.turns, items: r.items.map((it) => ({ window: it.window, local: it.local, weight: +it.weight.toFixed(2), emb: Array.from(it.emb, (x) => +x.toFixed(4)) })) },
        transcript: transcript ? { blocks: transcript.blocks, names: transcript.names } : null };
    }
    put('results', { id: 't3-' + r.startedAt, kind: 'T3 speakers', t: Date.now(), title: `${audioName}: ${spk.length} speakers, RTF ${rtf.toFixed(3)}`, data: exportObj() });
  }
  function timeline(turns, dur, spk) {
    return h('div', { class: 'timeline' }, turns.map((t) => h('div', { title: `${t.speaker} ${fmtClock(t.start)}–${fmtClock(t.end)}`, style: `left:${(t.start / dur) * 100}%;width:${Math.max(0.2, ((t.end - t.start) / dur) * 100)}%;background:${COLORS[spk.indexOf(t.speaker) % COLORS.length]}` })));
  }

  // ---- end-to-end transcript with rename / reassign ----
  function transcriptView() {
    const names = transcript.names;
    const spk = [...new Set(transcript.blocks.map((b) => b.speaker))];
    const list = h('div');
    const draw = () => list.replaceChildren(...transcript.blocks.map((b, i) => h('div', { style: 'margin:6px 0' },
      h('b', { style: `color:${COLORS[spk.indexOf(b.speaker) % COLORS.length]}` }, `[${fmtClock(b.start)}] `),
      h('select', { onchange: (e) => { transcript.blocks[i].speaker = e.target.value; draw(); } }, spk.map((s) => h('option', { value: s, selected: s === b.speaker }, names[s] || s))),
      ' ', b.text)));
    draw();
    return h('div', { class: 'card' }, h('h2', {}, 'End-to-end transcript (Groq words + on-device speakers)'),
      h('p', { class: 'mut' }, 'Rename a speaker: every line updates at once. Use the dropdown on a line to reassign it.'),
      h('div', { class: 'row' }, spk.map((s) => h('label', {}, h('span', { style: `color:${COLORS[spk.indexOf(s) % COLORS.length]}` }, s), h('input', { type: 'text', value: names[s] || '', placeholder: 'name', oninput: (e) => { names[s] = e.target.value; draw(); } })))),
      list,
      h('div', { class: 'row' },
        h('button', { class: 'btn sec', onclick: () => download('transcript.txt', exportTxt(transcript.blocks, names), 'text/plain') }, '.txt'),
        h('button', { class: 'btn sec', onclick: () => download('transcript.md', exportMd(transcript.blocks, names), 'text/markdown') }, '.md'),
        h('button', { class: 'btn sec', onclick: () => download('transcript.json', exportJson(transcript.blocks, names, { audio: audioName }), 'application/json') }, '.json'),
        h('button', { class: 'btn sec', onclick: () => navigator.clipboard.writeText(exportTxt(transcript.blocks, names)) }, 'Copy')));
  }
  async function e2e() {
    if (!lastLabel) return log('Run speaker detection first.');
    if (!settings.groqKey) return log('Add Groq key in Settings.');
    const mode = MODES.find((m) => m.id === st.e2eMode);
    log(`Transcribing with ${mode.label}…`);
    const r = await runMode(mode, audio, settings, log);
    if (!r.words.length) return log('No word timestamps returned – cannot align. Try another mode.');
    transcript = { blocks: wordsToBlocks(assignWords(r.words, lastLabel.turns)), names: { ...lastLabel.names } };
    showResult();
  }

  // ---- enrollment ----
  function drawEnroll() {
    enrollBox.replaceChildren(
      ...enrolled.map((p, i) => h('div', { class: 'row' }, h('b', {}, p.name), h('span', { class: 'mut' }, `voice sample ${p.sec?.toFixed?.(1) ?? '?'} s`), h('button', { class: 'btn sec', onclick: async () => { enrolled.splice(i, 1); await kv.set('voiceProfiles', enrolled); drawEnroll(); } }, 'remove'))),
      (() => { const name = h('input', { type: 'text', placeholder: 'Participant name' }); const status = h('span', { class: 'mut' });
        const add = async (samples) => { await ensureLoaded(); const r = await call({ type: 'embed', samples, id: name.value }); enrolled.push({ name: name.value || 'Person ' + (enrolled.length + 1), emb: r.emb, sec: samples.length / 16000 }); await kv.set('voiceProfiles', enrolled); drawEnroll(); };
        return h('div', { class: 'row' }, name,
          h('button', { class: 'btn sec', onclick: async () => { status.textContent = 'recording 8 s… speak normally'; const s = await navigator.mediaDevices.getUserMedia({ audio: true }); const rec = new MediaRecorder(s), parts = []; rec.ondataavailable = (e) => parts.push(e.data); rec.start(); await new Promise((r) => setTimeout(r, 8000)); rec.stop(); await new Promise((r) => (rec.onstop = r)); s.getTracks().forEach((t) => t.stop()); status.textContent = 'processing…'; await add(await decodeFileTo16k(new Blob(parts))); } }, 'Record 8 s'),
          h('input', { type: 'file', accept: 'audio/*', onchange: async (e) => add(await decodeFileTo16k(e.target.files[0])) }), status); })());
  }
  drawEnroll();

  const runOnce = async () => { if (!audio) return log('Load audio first.'); try { await ensureLoaded(); const b0 = await battery(); const r = await pass(1); r.startedAt = Date.now(); r.batt0 = b0; last = r; transcript = null; log(`Done: ${r.audioSec.toFixed(0)} s audio in ${(r.ms / 1000).toFixed(1)} s (RTF ${(r.ms / 1000 / r.audioSec).toFixed(3)}), ${r.items.length} embeddings`); showResult(); } catch (e) { log('ERROR ' + e.message); W?.terminate(); W = null; loaded = false; } };
  const runSustained = async () => {
    if (!audio) return log('Load audio first.');
    try {
      await ensureLoaded(); const t0 = Date.now(), b0 = await battery(), passes = []; let r;
      log(`Sustained load for ${st.sustainMin} min – unplug the charger, lock the screen if you like, and keep the phone in a pocket/on a table like in a meeting.`);
      while (Date.now() - t0 < st.sustainMin * 60e3) { r = await pass(passes.length + 1); passes.push({ rtf: r.ms / 1000 / r.audioSec, at: Date.now() - t0, batt: await battery() }); log(`pass ${passes.length}: RTF ${passes.at(-1).rtf.toFixed(3)}`); }
      Object.assign(r, { passes, batt0: b0, batt1: await battery(), sustainMs: Date.now() - t0, startedAt: Date.now() }); last = r; transcript = null; showResult();
    } catch (e) { log('ERROR ' + e.message); }
  };

  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'T3 · On-device speaker detection'),
      h('p', { class: 'mut' }, 'Decides whether speaker detection can run on the phone (the preferred plan) or must move to the cloud. Use a 10–30 min recording with 3–6 known speakers. "Run once" measures speed and accuracy. "Sustained" repeats the work for N minutes to expose thermal throttling and battery drain. Models are downloaded from Hugging Face on first use.'),
      h('div', { class: 'row' }, h('input', { type: 'file', accept: 'audio/*,video/*', onchange: async (e) => { info.textContent = 'decoding…'; setAudio(await decodeFileTo16k(e.target.files[0]), e.target.files[0].name); } }), sessSel,
        h('button', { class: 'btn sec', onclick: async () => sessSel.value && setAudio((await loadSessionAudio(sessSel.value, 30)).samples, 'session ' + sessSel.selectedOptions[0].text) }, 'Load session (first 30 min)')),
      info,
      h('details', {}, h('summary', {}, 'Options'), h('div', { class: 'row' }, num('minEmbSec', 'min solo speech for an embedding (s)'), num('threads', 'WASM threads', 1), num('sustainMin', 'sustained test minutes', 1),
        h('label', { class: 'col' }, h('span', { class: 'mut' }, 'embedding precision'), h('select', { onchange: (e) => { st.dtype = e.target.value; loaded = false; W?.terminate(); W = null; } }, ['fp32', 'q8', 'fp16'].map((x) => h('option', { value: x }, x)))))),
      h('h3', {}, 'Voice samples (optional, PRD §3.2 enrollment)'), enrollBox,
      h('h3', {}, 'Reference (optional, for DER)'), ref,
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: runOnce }, 'Run once'), h('button', { class: 'btn sec', onclick: runSustained }, 'Sustained load test'),
        h('select', { onchange: (e) => (st.e2eMode = e.target.value) }, MODES.filter((m) => !m.translate && !m.translit).map((m) => h('option', { value: m.id, selected: m.id === st.e2eMode }, m.label))),
        h('button', { class: 'btn sec', onclick: e2e }, 'Build full transcript (needs Groq)'))),
    h('div', { class: 'card' }, h('h3', {}, 'Log'), logBox), out);
}
