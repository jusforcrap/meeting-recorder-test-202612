// Processing pipeline (runs during and after meetings): Groq transcription + on-device speaker detection for every
// saved snippet, in chronological order, with offline/rate-limit retry; then rebuilds the speaker-attributed transcript.
import { env, AutoProcessor, AutoModelForAudioFrameClassification, AutoModel } from '@huggingface/transformers';
import { get, put, all, bySession, update, logEvent } from '../lib/db.js';
import { sessionDir, readFile } from '../lib/opfs.js';
import { transcribe, GROQ_BASE } from '../../src/lib/groq.js';
import { decodeWav, encodeWav } from '../../src/lib/wav.js';
import { decodePowerset, framesToTurns, soloMask } from '../../src/lib/powerset.js';
import { rebuildSession } from '../lib/assembly.js';
import { OUTPUT_FORMATS } from '../lib/settings.js';

let cfg = null; // {base, settings}
const status = { asr: 'idle', diar: 'idle', asrRetryAt: 0, diarRetryAt: 0, asrError: '', diarError: '' };
const say = () => postMessage({ type: 'status', status: { ...status } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pendingSnippets(field) {
  const sessions = (await all('sessions')).filter((s) => ['recording', 'interrupted', 'processing'].includes(s.status)).sort((a, b) => a.startedAt - b.startedAt);
  for (const s of sessions) {
    const sn = (await bySession('snippets', s.id)).filter((x) => x.status === 'saved' && x[field] !== 'done' && (x[field + 'RetryAt'] || 0) <= Date.now()).sort((a, b) => a.index - b.index);
    if (sn.length) return { session: s, snippet: sn[0] };
  }
  return null;
}
async function snippetBlob(sn) { return readFile(await sessionDir(sn.sessionId), sn.file); }

// ---------------- transcription ----------------
async function asrStep() {
  if (!cfg?.settings.groqKey) { status.asr = 'no-key'; return false; }
  if (Date.now() < status.asrRetryAt) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) { status.asr = 'offline'; return false; }
  const job = await pendingSnippets('asr'); if (!job) { status.asr = 'idle'; return false; }
  const { session, snippet } = job; status.asr = 'working';
  const fmt = OUTPUT_FORMATS[session.outputFormat] || OUTPUT_FORMATS.roman;
  let blob; try { blob = await snippetBlob(snippet); } catch (e) { await update('snippets', snippet.id, (s) => { s.asr = 'done'; s.asrError = 'audio missing'; }); return true; }
  const r = await transcribe({ key: cfg.settings.groqKey, blob, filename: snippet.file, model: fmt.model, language: fmt.language, translate: fmt.translate, prompt: fmt.prompt === 'roman' ? cfg.settings.romanPrompt : undefined });
  if (r.ok) {
    let tr = { text: r.json.text, words: r.json.words, segments: (r.json.segments || []).map((g) => ({ start: g.start, end: g.end, text: g.text })), language: r.json.language };
    if (fmt.prompt === 'roman') tr = await romanFallback(tr, blob, snippet);
    await put('transcripts', { id: snippet.id, snippetId: snippet.id, sessionId: snippet.sessionId, ...tr });
    await update('snippets', snippet.id, (s) => { s.asr = 'done'; });
    status.asrError = ''; dirty.add(snippet.sessionId); return true;
  }
  const attempts = (snippet.asrAttempts || 0) + 1;
  if (r.status === 429) { status.asrRetryAt = Date.now() + (r.retryAfterMs ?? 30000); status.asr = 'rate-limited'; status.asrError = 'Groq free-tier limit reached; waiting'; }
  else if (r.status === 401) { status.asr = 'bad-key'; status.asrError = 'Groq rejected the API key'; status.asrRetryAt = Date.now() + 60000; }
  else if (r.networkError) { status.asr = 'offline'; status.asrError = 'No connection to Groq'; status.asrRetryAt = Date.now() + 15000; }
  else {
    status.asrError = `Groq error ${r.status}`;
    await update('snippets', snippet.id, (s) => { s.asrAttempts = attempts; s.asrRetryAt = Date.now() + Math.min(600000, 5000 * 2 ** attempts); if (attempts >= 8 || (r.status >= 400 && r.status < 500 && r.status !== 408)) { s.asr = 'done'; s.asrError = `${r.status} ${r.text || ''}`.slice(0, 200); } });
  }
  logEvent(snippet.sessionId, 'asr_fail', { status: r.status, text: r.text?.slice(0, 200) });
  return false;
}

const countWords = (t) => (t || '').trim().split(/\s+/).filter(Boolean).length;
/**
 * Forcing English on mostly-Hindi audio can make Whisper translate or silently skip speech. If the romanised
 * result is implausibly short for the snippet's length, re-transcribe with automatic language detection and
 * romanise that with a Groq LLM (segment by segment, so timestamps for speaker alignment are kept).
 */
async function romanFallback(tr, blob, snippet) {
  const sec = (snippet.durationMs || 0) / 1000, words = countWords(tr.text);
  if (sec < 4 || words / sec >= cfg.settings.minWordsPerSec) return tr;
  const r2 = await transcribe({ key: cfg.settings.groqKey, blob, filename: snippet.file, model: 'whisper-large-v3' });
  if (!r2.ok) return { ...tr, fallback: 'failed:' + r2.status };
  const segs = (r2.json.segments || []).map((g) => ({ start: g.start, end: g.end, text: g.text.trim() })).filter((g) => g.text);
  if (countWords(r2.json.text) <= words * 1.2 || !segs.length) return { ...tr, fallback: 'no-better' };
  let out = segs;
  if (/[\u0900-\u097F]/.test(r2.json.text)) { // Devanagari → romanise, one numbered line per segment
    const body = segs.map((g, i) => `${i + 1}: ${g.text}`).join('\n');
    const sys = 'Convert each numbered line of this Hindi/Hinglish meeting transcript into Romanised Hinglish, the way Indians type Hindi in Latin letters (e.g. "मैं कल भेज दूँगा" -> "main kal bhej dunga"). Keep English words in normal spelling. Do not translate, summarise or merge lines. Keep the same numbering, one line per number, nothing else.';
    try {
      const res = await fetch(`${GROQ_BASE}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${cfg.settings.groqKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: cfg.settings.llmModel, temperature: 0, messages: [{ role: 'system', content: sys }, { role: 'user', content: body }] }) });
      if (res.ok) {
        const txt = (await res.json()).choices?.[0]?.message?.content || ''; const map = {};
        for (const line of txt.split('\n')) { const m = /^\s*(\d+)\s*[:.)-]\s*(.*)$/.exec(line); if (m) map[+m[1]] = m[2].trim(); }
        out = segs.map((g, i) => ({ ...g, text: map[i + 1] || g.text }));
      }
    } catch {}
  }
  logEvent(snippet.sessionId, 'asr_fallback', { snippet: snippet.index, wordsBefore: words, wordsAfter: countWords(out.map((g) => g.text).join(' ')) });
  return { text: out.map((g) => g.text).join(' '), words: null, segments: out, language: r2.json.language, fallback: 'auto+romanised', firstPass: tr.text };
}

// ---------------- speaker detection ----------------
let M = null;
async function loadDiar() {
  if (M) return M;
  if (cfg.settings.mockDiarization) return (M = { mock: true });
  env.allowLocalModels = false;
  env.backends.onnx.wasm.wasmPaths = { mjs: cfg.base + 'ort/ort-wasm-simd-threaded.mjs', wasm: cfg.base + 'ort/ort-wasm-simd-threaded.wasm' };
  env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? 2 : 1;
  const [segProc, seg, embProc, emb] = await Promise.all([
    AutoProcessor.from_pretrained(cfg.settings.segModel), AutoModelForAudioFrameClassification.from_pretrained(cfg.settings.segModel, { dtype: 'fp32', device: 'wasm' }),
    AutoProcessor.from_pretrained(cfg.settings.embModel), AutoModel.from_pretrained(cfg.settings.embModel, { dtype: 'fp32', device: 'wasm' })]);
  return (M = { segProc, seg, embProc, emb });
}
async function embed(samples) {
  if (M.mock) { // deterministic fake voice for automated tests: loudness band → "speaker"
    let e = 0; for (const x of samples) e += x * x; const band = Math.sqrt(e / samples.length) > 0.05 ? 1 : 0;
    return Float32Array.from({ length: 32 }, (_, i) => (i % 2 === band ? 1 : 0.05));
  }
  const out = await M.emb(await M.embProc(samples));
  return Float32Array.from((out.embeddings ?? Object.values(out)[0]).data);
}
async function diarize(samples) {
  const SR = 16000, win = 10 * SR, turns = [], items = [];
  for (let w = 0, k = 0; w < samples.length; w += win, k++) {
    const chunk = samples.subarray(w, Math.min(samples.length, w + win)); if (chunk.length < SR / 2) break;
    let active, frameSec;
    if (M.mock) { frameSec = 0.1; active = Array.from({ length: Math.floor(chunk.length / 1600) }, () => [0]); }
    else { const { logits } = await M.seg(await M.segProc(chunk)); const [, n, c] = logits.dims; active = decodePowerset(logits.data, n, c); frameSec = chunk.length / SR / n; }
    for (const t of framesToTurns(active, frameSec, w / SR)) turns.push({ ...t, window: k });
    for (const spk of [0, 1, 2]) {
      const mask = soloMask(active, spk); const n = mask.filter(Boolean).length; if (n * frameSec < 1.0) continue;
      const buf = new Float32Array(Math.ceil(n * frameSec * SR) + SR); let o = 0;
      for (let f = 0; f < active.length; f++) if (mask[f]) { const a = Math.floor(f * frameSec * SR), b = Math.min(chunk.length, Math.floor((f + 1) * frameSec * SR)); buf.set(chunk.subarray(a, b), o); o += b - a; }
      items.push({ window: k, local: spk, weight: o / SR, emb: await embed(buf.subarray(0, o)) });
    }
  }
  return { turns, items };
}
async function diarStep() {
  if (Date.now() < status.diarRetryAt) return false;
  const job = await pendingSnippets('diar'); if (!job) { status.diar = 'idle'; return false; }
  status.diar = M ? 'working' : 'loading-models';
  try { await loadDiar(); } catch (e) { status.diar = 'models-unavailable'; status.diarError = 'Speaker models could not be downloaded (needs internet once).'; status.diarRetryAt = Date.now() + 60000; logEvent(null, 'diar_load_fail', { err: String(e) }); return false; }
  status.diar = 'working'; status.diarError = '';
  const { snippet } = job;
  try {
    const { samples } = decodeWav(new Uint8Array(await (await snippetBlob(snippet)).arrayBuffer()));
    const d = await diarize(samples);
    await put('diar', { id: snippet.id, snippetId: snippet.id, sessionId: snippet.sessionId, ...d });
    await update('snippets', snippet.id, (s) => { s.diar = 'done'; });
  } catch (e) {
    await update('snippets', snippet.id, (s) => { s.diarAttempts = (s.diarAttempts || 0) + 1; s.diarRetryAt = Date.now() + 30000; if (s.diarAttempts >= 3) { s.diar = 'done'; s.diarError = String(e).slice(0, 200); } });
  }
  dirty.add(snippet.sessionId); return true;
}

// ---------------- assembly ----------------
const dirty = new Set(); const lastBuild = new Map(); let assembling = null;
function assemble() { // never re-entrant: concurrent runs could drop a "meeting ended" mark
  if (!assembling) assembling = assembleOnce().finally(() => { assembling = null; });
  return assembling;
}
async function assembleOnce() {
  for (const sid of [...dirty]) {
    const s = await get('sessions', sid); if (!s) { dirty.delete(sid); continue; }
    const sn = (await bySession('snippets', sid)).filter((x) => x.status === 'saved');
    const pending = sn.filter((x) => x.asr !== 'done' || x.diar !== 'done').length;
    if (s.status === 'processing' && pending === 0) {
      dirty.delete(sid);
      try { await rebuildSession(sid, { final: true }); await writeSamples(sid); await update('sessions', sid, (x) => { if (x.status === 'processing') { x.status = 'ready'; x.readyAt = Date.now(); } }); }
      catch (e) { dirty.add(sid); throw e; }
      postMessage({ type: 'session', sessionId: sid });
    } else if (Date.now() - (lastBuild.get(sid) || 0) > (s.status === 'recording' ? 20000 : 8000)) {
      dirty.delete(sid); lastBuild.set(sid, Date.now());
      try { await rebuildSession(sid, { final: s.status === 'ready' }); } catch (e) { dirty.add(sid); throw e; }
      postMessage({ type: 'session', sessionId: sid });
    }
  }
}
async function sweep() { // safety net: finished meetings whose work is complete always get finalised
  for (const s of (await all('sessions')).filter((x) => x.status === 'processing')) dirty.add(s.id);
}
async function writeSamples(sid) { // short clip per speaker that survives raw-audio deletion
  try {
    const dir = await sessionDir(sid), sd = await dir.getDirectoryHandle('samples', { create: true });
    const sn = new Map((await bySession('snippets', sid)).map((x) => [x.id, x]));
    for (const sp of await bySession('speakers', sid)) {
      if (!sp.sample) continue; const s = sn.get(sp.sample.snippetId); if (!s) continue;
      const { samples } = decodeWav(new Uint8Array(await (await readFile(dir, s.file)).arrayBuffer()));
      const clip = samples.subarray(Math.floor(sp.sample.start * 16000), Math.floor(sp.sample.end * 16000));
      const w = await (await sd.getFileHandle(`${sp.id}.wav`, { create: true })).createWritable(); await w.write(encodeWav(clip)); await w.close();
    }
  } catch (e) { logEvent(sid, 'samples_fail', { err: String(e) }); }
}

async function loop() {
  let asrBusy = false, diarBusy = false, ticks = 0;
  const tickAsr = async () => { if (asrBusy) return; asrBusy = true; try { while (await asrStep()) say(); } finally { asrBusy = false; say(); } };
  const tickDiar = async () => { if (diarBusy) return; diarBusy = true; try { while (await diarStep()) { say(); await assemble().catch(() => {}); } } finally { diarBusy = false; say(); } };
  new BroadcastChannel('mr-pipeline').onmessage = (e) => { if (e.data.type === 'snippet') { tickAsr(); tickDiar(); } if (e.data.type === 'session-ended') { dirty.add(e.data.sessionId); lastBuild.set(e.data.sessionId, 0); assemble().catch(() => {}).then(say); } };
  self.addEventListener('online', () => { status.asrRetryAt = 0; tickAsr(); });
  for (;;) {
    tickAsr(); tickDiar();
    if (++ticks % 10 === 0) await sweep();
    try { await assemble(); } catch (e) { logEvent(null, 'assemble_fail', { err: String(e?.stack || e) }); }
    await sleep(3000);
  }
}
self.onmessage = (e) => {
  if (e.data.type === 'config') {
    const first = !cfg; cfg = e.data.cfg; status.asrRetryAt = 0;
    if (!e.data.cfg.settings.mockDiarization && M?.mock) M = null;
    if (first) { (async () => { for (const s of (await all('sessions')).filter((x) => x.status === 'processing')) dirty.add(s.id); })(); loop(); }
  }
  if (e.data.type === 'rebuild') { dirty.add(e.data.sessionId); lastBuild.set(e.data.sessionId, 0); }
  if (e.data.type === 'embed') (async () => { // voice sample → averaged embedding over 3 s windows
    try {
      await loadDiar(); const s = e.data.samples, w = 3 * 16000, step = 1.5 * 16000, vs = [];
      for (let o = 0; o === 0 || o + w <= s.length; o += step) vs.push(await embed(s.subarray(o, Math.min(s.length, o + w))));
      const avg = new Float32Array(vs[0].length); for (const v of vs) { const n = Math.hypot(...v) || 1; v.forEach((x, i) => (avg[i] += x / n)); }
      postMessage({ type: 'embedded', reqId: e.data.reqId, emb: avg });
    } catch (err) { postMessage({ type: 'embedded', reqId: e.data.reqId, error: 'Could not analyse the voice sample: ' + err }); }
  })();
};
