// Records one meeting: Silero VAD → segmenter → crash-safe WAV snippets in OPFS + metadata in IndexedDB.
import * as ort from 'onnxruntime-web/wasm';
import { Segmenter } from '../../src/lib/segmenter.js';
import { wavHeader, floatToInt16 } from '../../src/lib/wav.js';
import { put, get, bySession, update, logEvent } from '../lib/db.js';
import { sessionDir } from '../lib/opfs.js';

const FRAME = 512, SR = 16000, FRAME_MS = 32;
let S = null;
const ping = new BroadcastChannel('mr-pipeline');

async function loadVad(base) {
  ort.env.wasm.wasmPaths = base + 'ort/'; ort.env.wasm.numThreads = 1;
  const sess = await ort.InferenceSession.create(base + 'models/silero_vad_v5.onnx', { executionProviders: ['wasm'] });
  const fresh = () => new ort.Tensor('float32', new Float32Array(256), [2, 1, 128]);
  let state = fresh(); const sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);
  return { async prob(f) { const o = await sess.run({ input: new ort.Tensor('float32', f, [1, FRAME]), state, sr }); state = o.stateN; return o.output.data[0]; }, reset() { state = fresh(); } };
}
class Writer {
  constructor(dir) { this.dir = dir; this.c = null; }
  async open(file, frames) {
    const h = await (await this.dir.getFileHandle(file, { create: true })).createSyncAccessHandle();
    h.truncate(0); h.write(wavHeader(SR, 0), { at: 0 });
    this.c = { h, n: 0, since: 0 }; for (const f of frames) this.append(f); h.flush();
  }
  append(f) {
    const c = this.c; if (!c) return;
    const pcm = floatToInt16(f); c.h.write(new Uint8Array(pcm.buffer), { at: 44 + c.n * 2 }); c.n += pcm.length;
    if (++c.since >= 94) { c.h.write(wavHeader(SR, c.n), { at: 0 }); c.h.flush(); c.since = 0; }
  }
  close(samples) { const c = this.c; if (!c) return 0; const n = Math.min(samples, c.n); c.h.truncate(44 + n * 2); c.h.write(wavHeader(SR, n), { at: 0 }); c.h.flush(); c.h.close(); this.c = null; return n; }
}

async function onFrame({ frame }) {
  if (!S || S.stopped || S.paused) return;
  const g = S.frames++;
  let p = 0; try { p = await S.vad.prob(frame); } catch {}
  S.lastProb = p;
  S.store.push(frame); S.storeBase = g + 1 - S.store.length;
  for (const e of S.seg.push(g, p)) await handle(e);
  const keep = S.openStart ?? g + 1 - S.seg.n.preroll; const drop = keep - S.storeBase;
  if (drop > 256) { S.store.splice(0, drop); S.storeBase += drop; }
  if (S.openStart != null) S.writer.append(frame);
}
const wallAt = (f) => { let a = S.anchors[0]; for (const x of S.anchors) if (x.frame <= f) a = x; return a.wall + (f - a.frame) * FRAME_MS; };
async function handle(e) {
  if (e.type === 'open') {
    S.openStart = e.start;
    const index = S.nextIndex++;
    const meta = { id: `${S.id}:${String(index).padStart(5, '0')}`, sessionId: S.id, index, file: `snip-${String(index).padStart(5, '0')}.wav`, wallStart: wallAt(e.start), status: 'recording' };
    S.cur = meta; await put('snippets', meta);
    await S.writer.open(meta.file, S.store.slice(e.start - S.storeBase, S.frames - 1 - S.storeBase));
  } else {
    const meta = S.cur; S.cur = null; S.openStart = null;
    const n = S.writer.close((e.end - e.start) * FRAME);
    meta.durationMs = Math.round(n / 16); meta.reason = e.reason;
    if (!e.keep) { meta.status = 'discarded'; await S.dir.removeEntry(meta.file).catch(() => {}); }
    else { meta.status = 'saved'; meta.asr = 'pending'; meta.diar = 'pending'; S.speechMs += meta.durationMs; S.saved++; }
    await put('snippets', meta);
    if (meta.status === 'saved') ping.postMessage({ type: 'snippet', sessionId: S.id });
  }
}
async function appendFull(file, blob) {
  if (S.full?.file !== file) { try { S.full?.h.close(); } catch {} const h = await (await S.dir.getFileHandle(file, { create: true })).createSyncAccessHandle(); S.full = { file, h, at: h.getSize() }; }
  const buf = new Uint8Array(await blob.arrayBuffer()); S.full.h.write(buf, { at: S.full.at }); S.full.at += buf.length; S.full.h.flush();
}
async function heartbeat() {
  if (!S) return;
  const now = Date.now();
  await update('sessions', S.id, (s) => { s.lastHeartbeat = now; s.speechMs = (S.baseSpeechMs || 0) + S.speechMs; s.recordedMs = (S.baseRecordedMs || 0) + S.recMs + (S.paused ? 0 : now - S.resumedAt); return s; });
}
async function recover(id) {
  const dir = await sessionDir(id); const out = [];
  for (const m of (await bySession('snippets', id)).filter((s) => s.status === 'recording')) {
    try {
      const h = await (await dir.getFileHandle(m.file)).createSyncAccessHandle();
      const n = Math.max(0, Math.floor((h.getSize() - 44) / 2)); h.write(wavHeader(SR, n), { at: 0 }); h.flush(); h.close();
      Object.assign(m, { durationMs: Math.round(n / 16), reason: 'recovered', status: n > 16000 ? 'saved' : 'discarded' });
      if (m.status === 'saved') Object.assign(m, { asr: 'pending', diar: 'pending' }); else await dir.removeEntry(m.file).catch(() => {});
    } catch (e) { m.status = 'lost'; m.error = String(e); }
    await put('snippets', m); out.push(m.status);
  }
  return out;
}

async function init(d) {
  const prior = await bySession('snippets', d.sessionId); const sess = await get('sessions', d.sessionId);
  S = { id: d.sessionId, dir: await sessionDir(d.sessionId), vad: await loadVad(d.base), seg: new Segmenter(d.segConfig), frames: 0, store: [], storeBase: 0, openStart: null, cur: null,
    nextIndex: prior.length ? Math.max(...prior.map((p) => p.index)) + 1 : 0, speechMs: 0, saved: 0, baseSpeechMs: sess?.speechMs || 0, baseRecordedMs: sess?.recordedMs || 0,
    anchors: [{ frame: 0, wall: d.at }], resumedAt: d.at, recMs: 0, paused: false, stopped: false, lastProb: 0 };
  S.writer = new Writer(S.dir);
}
self.onmessage = async (ev) => {
  const d = ev.data;
  try {
    if (d.type === 'import') {
      // an existing recording (e.g. a phone-call file), decoded to 16 kHz on the main thread, run through the same VAD + snippet pipeline
      await init(d); const n = Math.floor(d.samples.length / FRAME);
      for (let i = 0; i < n; i++) { await onFrame({ frame: d.samples.subarray(i * FRAME, (i + 1) * FRAME) }); if (i % 2000 === 0) postMessage({ type: 'progress', done: i / n }); }
      for (const e of S.seg.flush(S.frames)) await handle(e);
      await update('sessions', S.id, (s) => { s.speechMs = S.speechMs; s.recordedMs = Math.round(n * FRAME_MS); s.lastHeartbeat = Date.now(); });
      S.stopped = true; postMessage({ type: 'imported', saved: S.saved, speechMs: S.speechMs });
    } else if (d.type === 'start') {
      await init(d);
      d.port.onmessage = (m) => (S.chain = (S.chain || Promise.resolve()).then(() => onFrame(m.data)));
      S.hb = setInterval(heartbeat, 5000);
      S.live = setInterval(() => postMessage({ type: 'live', frames: S.frames, prob: S.lastProb, open: S.openStart != null, saved: S.saved, speechMs: S.speechMs }), 1000);
      postMessage({ type: 'started' });
    } else if (d.type === 'pause') {
      await (S.chain || Promise.resolve());
      for (const e of S.seg.flush(S.frames)) await handle(e);
      S.vad.reset(); if (!S.paused) { S.recMs += d.at - S.resumedAt; S.paused = true; }
      await heartbeat(); postMessage({ type: 'paused' });
    } else if (d.type === 'resume') {
      if (S.paused) { S.paused = false; S.resumedAt = d.at; S.anchors.push({ frame: S.frames, wall: d.at }); }
    } else if (d.type === 'newport') {
      d.port.onmessage = (m) => (S.chain = (S.chain || Promise.resolve()).then(() => onFrame(m.data)));
    } else if (d.type === 'full') {
      S.fullChain = (S.fullChain || Promise.resolve()).then(() => appendFull(d.file, d.blob)).catch((e) => logEvent(S.id, 'full_recording_error', { err: String(e) }));
    } else if (d.type === 'stop') {
      await (S.chain || Promise.resolve()); await (S.fullChain || Promise.resolve()); try { S.full?.h.close(); } catch {} S.full = null;
      for (const e of S.seg.flush(S.frames)) await handle(e);
      if (!S.paused) { S.recMs += d.at - S.resumedAt; S.paused = true; }
      await heartbeat(); S.stopped = true; clearInterval(S.hb); clearInterval(S.live);
      postMessage({ type: 'stopped' });
    } else if (d.type === 'recover') postMessage({ type: 'recovered', result: await recover(d.sessionId) });
  } catch (err) { postMessage({ type: 'error', error: String(err?.stack || err) }); if (S) logEvent(S.id, 'recorder_error', { err: String(err) }); }
};
