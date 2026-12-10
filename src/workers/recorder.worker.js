// Recorder worker: Silero VAD + segmenter + crash-safe OPFS snippet writer + heartbeats + optional Groq upload queue.
import * as ort from 'onnxruntime-web/wasm';
import { Segmenter } from '../lib/segmenter.js';
import { wavHeader, floatToInt16 } from '../lib/wav.js';
import { put, get, bySession, logEvent } from '../lib/db.js';
import { transcribe } from '../lib/groq.js';

const FRAME = 512, SR = 16000, FRAME_MS = 32;
let S = null; // session state

async function loadVad(base) {
  ort.env.wasm.wasmPaths = base + 'ort/';
  ort.env.wasm.numThreads = 1;
  const sess = await ort.InferenceSession.create(base + 'models/silero_vad_v5.onnx', { executionProviders: ['wasm'] });
  let state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
  const sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);
  return {
    async prob(frame) {
      const out = await sess.run({ input: new ort.Tensor('float32', frame, [1, FRAME]), state, sr });
      state = out.stateN; return out.output.data[0];
    },
    reset() { state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]); },
  };
}

async function sessionDir(sessionId) {
  const root = await navigator.storage.getDirectory();
  const s = await root.getDirectoryHandle('sessions', { create: true });
  return s.getDirectoryHandle(sessionId, { create: true });
}

// ---- snippet writer -------------------------------------------------------
class SnippetWriter {
  constructor(dir) { this.dir = dir; this.cur = null; }
  async open(meta, frames) {
    const fh = await this.dir.getFileHandle(meta.file, { create: true });
    const h = await fh.createSyncAccessHandle();
    h.truncate(0); h.write(wavHeader(SR, 0), { at: 0 });
    this.cur = { meta, h, samples: 0, sinceFlush: 0 };
    for (const f of frames) this.append(f);
    h.flush();
  }
  append(frame) {
    const c = this.cur; if (!c) return;
    const pcm = floatToInt16(frame);
    c.h.write(new Uint8Array(pcm.buffer), { at: 44 + c.samples * 2 });
    c.samples += pcm.length;
    if (++c.sinceFlush >= 94) { // ~3 s: header + data durable for crash recovery
      c.h.write(wavHeader(SR, c.samples), { at: 0 }); c.h.flush(); c.sinceFlush = 0;
    }
  }
  close(numSamples) {
    const c = this.cur; if (!c) return null;
    const n = Math.min(numSamples, c.samples);
    c.h.truncate(44 + n * 2); c.h.write(wavHeader(SR, n), { at: 0 }); c.h.flush(); c.h.close();
    this.cur = null; return n;
  }
  abort() { if (this.cur) { try { this.cur.h.close(); } catch {} this.cur = null; } }
}

// ---- upload queue -----------------------------------------------------------
const Q = { running: false, timer: null };
async function pumpUploads() {
  if (!S?.groq?.enabled || Q.running) return;
  Q.running = true;
  try {
    while (true) {
      const now = Date.now();
      const items = (await bySession('snippets', S.id)).filter((s) => s.status === 'saved' && ['pending', 'rate_limited', 'error'].includes(s.asr) && (s.asrRetryAt || 0) <= now && (s.asrAttempts || 0) < 8).sort((a, b) => a.index - b.index);
      if (!items.length) break;
      const sn = items[0];
      const fh = await S.dir.getFileHandle(sn.file);
      const blob = await fh.getFile();
      sn.asr = 'in_flight'; await put('snippets', sn);
      const r = await transcribe({ key: S.groq.key, blob, filename: sn.file, model: S.groq.model, language: S.groq.language || undefined, prompt: S.groq.prompt || undefined });
      sn.asrAttempts = (sn.asrAttempts || 0) + 1;
      S.uploadStats.requests++;
      if (r.ok) {
        sn.asr = 'done'; S.uploadStats.done++;
        await put('transcripts', { id: sn.id, sessionId: S.id, index: sn.index, text: r.json?.text, words: r.json?.words, segments: r.json?.segments, ms: r.ms });
      } else if (r.status === 429) {
        sn.asr = 'rate_limited'; S.uploadStats.rateLimited++;
        sn.asrRetryAt = Date.now() + (r.retryAfterMs ?? 30000);
        await logEvent(S.id, 'asr_429', { snippet: sn.index, retryAfterMs: r.retryAfterMs, headers: r.headers });
      } else {
        sn.asr = 'error'; S.uploadStats.errors++;
        sn.asrRetryAt = Date.now() + Math.min(300000, 5000 * 2 ** sn.asrAttempts);
        sn.asrError = `${r.status} ${r.text || ''}`.slice(0, 200);
        await logEvent(S.id, 'asr_error', { snippet: sn.index, status: r.status, err: sn.asrError, online: r.online });
      }
      sn.asrMs = r.ms; await put('snippets', sn);
      if (!r.ok) break; // back off; timer will retry
    }
  } catch (e) { await logEvent(S?.id, 'asr_queue_exception', { err: String(e) }); }
  finally { Q.running = false; }
}

// ---- main frame loop ---------------------------------------------------------
async function onFrame({ frame, idx }) {
  if (!S || S.stopped || S.paused) return; // muted/interrupted tracks still deliver silent frames: not counted
  // detect frames dropped between worklet and worker (should never happen) and audio-thread gaps
  if (S.expectIdx !== null && idx !== S.expectIdx) await logEvent(S.id, 'frame_index_jump', { expected: S.expectIdx, got: idx });
  S.expectIdx = idx + 1;
  const g = S.frames++; // global frame counter for this session (pauses do not advance it)
  const t0 = performance.now();
  let p;
  try { p = await S.vad.prob(frame); } catch (e) { p = 0; S.vadErrors++; }
  S.vadMs += performance.now() - t0; S.vadN++;
  if (p >= S.seg.c.posThreshold) S.speechFrames++;
  if (S.openStart != null) { S.snipMax = Math.max(S.snipMax, p); S.snipSum += p; S.snipN++; }
  S.lastProb = p;
  // frame store for pre-roll and force-split carry
  S.store.push(frame); S.storeBase = g + 1 - S.store.length;
  for (const e of S.seg.push(g, p)) await handleEvent(e);
  const keepFrom = S.openStart ?? (g + 1 - S.seg.n.preroll);
  const drop = keepFrom - S.storeBase;
  if (drop > 256) { S.store.splice(0, drop); S.storeBase += drop; }
  if (S.openStart != null) S.writer.append(frame);
}
function framesFrom(start, endExcl) { return S.store.slice(start - S.storeBase, endExcl - S.storeBase); }
function wallAtFrame(f) { // map session frame -> wall clock using resume anchors
  let a = S.anchors[0]; for (const x of S.anchors) if (x.frame <= f) a = x; return a.wall + (f - a.frame) * FRAME_MS;
}
async function handleEvent(e) {
  if (e.type === 'open') {
    S.openStart = e.start;
    const index = S.nextIndex++;
    const meta = { id: `${S.id}:${String(index).padStart(5, '0')}`, sessionId: S.id, index, file: `snip-${String(index).padStart(5, '0')}.wav`, startFrame: e.start, startMs: e.start * FRAME_MS, wallStart: wallAtFrame(e.start), status: 'recording', continuation: !!e.continuation };
    S.curMeta = meta; S.snipMax = 0; S.snipSum = 0; S.snipN = 0;
    await put('snippets', meta);
    // frames up to and including the current one that belong to the snippet, except the current one (appended after)
    await S.writer.open(meta, framesFrom(e.start, S.frames - 1));
  } else if (e.type === 'close') {
    const meta = S.curMeta; S.curMeta = null; S.openStart = null;
    const n = S.writer.close((e.end - e.start) * FRAME);
    if (!e.keep) { S.discarded++; if (!S.keepDiscarded) await S.dir.removeEntry(meta.file).catch(() => {}); meta.status = 'discarded'; meta.kept = !!S.keepDiscarded; }
    else { meta.status = 'saved'; S.saved++; S.speechSavedMs += n / 16; if (S.groq?.enabled) meta.asr = 'pending'; }
    Object.assign(meta, { maxProb: +S.snipMax.toFixed(3), meanProb: S.snipN ? +(S.snipSum / S.snipN).toFixed(3) : 0, endFrame: e.end, durationMs: Math.round(n / 16), reason: e.reason, speechMs: e.speechFrames * FRAME_MS, closedAt: Date.now() });
    await put('snippets', meta);
    if (meta.status === 'saved') pumpUploads();
  }
}

async function heartbeat() {
  if (!S) return;
  const now = Date.now();
  const expectedMs = S.recordingMs + (S.paused ? 0 : now - S.resumedAt);
  const audioMs = S.frames * FRAME_MS;
  let est = null; try { est = await navigator.storage.estimate(); } catch {}
  const hb = { sessionId: S.id, t: now, audioMs, expectedMs, deficitMs: expectedMs - audioMs, frames: S.frames, saved: S.saved, discarded: S.discarded, speechSavedMs: S.speechSavedMs, speechFrames: S.speechFrames, vadMsAvg: S.vadN ? S.vadMs / S.vadN : 0, vadErrors: S.vadErrors, paused: S.paused, storageUsage: est?.usage, storageQuota: est?.quota, uploads: { ...S.uploadStats } };
  S.vadMs = 0; S.vadN = 0;
  await put('heartbeats', hb);
  const sess = await get('sessions', S.id); if (sess) { sess.lastHeartbeat = now; sess.stats = hb; await put('sessions', sess); }
  postMessage({ type: 'heartbeat', hb });
}

// ---- crash recovery -----------------------------------------------------------
async function recover(sessionId) {
  const dir = await sessionDir(sessionId);
  const sn = (await bySession('snippets', sessionId)).filter((s) => s.status === 'recording');
  const out = [];
  for (const m of sn) {
    try {
      const fh = await dir.getFileHandle(m.file);
      const h = await fh.createSyncAccessHandle();
      const size = h.getSize(), n = Math.max(0, Math.floor((size - 44) / 2));
      h.write(wavHeader(SR, n), { at: 0 }); h.flush(); h.close();
      Object.assign(m, { status: n > 16000 * 0.6 ? 'saved' : 'discarded', reason: 'recovered', durationMs: Math.round(n / 16), recovered: true });
      if (m.status === 'discarded') await dir.removeEntry(m.file).catch(() => {});
    } catch (e) { m.status = 'lost'; m.error = String(e); }
    await put('snippets', m); out.push({ index: m.index, status: m.status, durationMs: m.durationMs });
  }
  return out;
}

self.onmessage = async (e) => {
  const d = e.data;
  try {
    if (d.type === 'start') {
      const dir = await sessionDir(d.sessionId);
      const prior = await bySession('snippets', d.sessionId);
      S = {
        id: d.sessionId, dir, vad: await loadVad(d.base), seg: new Segmenter(d.segConfig), writer: new SnippetWriter(dir),
        frames: 0, expectIdx: null, store: [], storeBase: 0, openStart: null, curMeta: null, nextIndex: prior.length ? Math.max(...prior.map((p) => p.index)) + 1 : 0,
        saved: 0, discarded: 0, speechSavedMs: 0, speechFrames: 0, vadMs: 0, vadN: 0, vadErrors: 0, lastProb: 0,
        anchors: [{ frame: 0, wall: d.at }], resumedAt: d.at, recordingMs: 0, paused: false, stopped: false,
        groq: d.groq, keepDiscarded: !!d.keepDiscarded, snipMax: 0, snipSum: 0, snipN: 0, uploadStats: { requests: 0, done: 0, rateLimited: 0, errors: 0 },
      };
      d.port.onmessage = (m) => { S.chain = (S.chain || Promise.resolve()).then(() => onFrame(m.data)); };
      S.hbTimer = setInterval(heartbeat, 10000);
      Q.timer = setInterval(pumpUploads, 15000);
      self.addEventListener('online', () => { logEvent(S?.id, 'worker_online'); pumpUploads(); });
      postMessage({ type: 'started' });
      setInterval(() => S && postMessage({ type: 'live', frames: S.frames, saved: S.saved, discarded: S.discarded, speechSavedMs: S.speechSavedMs, prob: S.lastProb, open: S.openStart != null, uploads: S.uploadStats }), 1000);
    } else if (d.type === 'pause' || d.type === 'interrupted') {
      await (S.chain || Promise.resolve());
      for (const ev of S.seg.flush(S.frames)) await handleEvent(ev);
      S.vad.reset(); S.expectIdx = null;
      if (!S.paused) { S.recordingMs += d.at - S.resumedAt; S.paused = true; }
      await logEvent(S.id, 'worker_' + d.type, { frames: S.frames });
      postMessage({ type: 'paused' });
    } else if (d.type === 'resume') {
      if (S.paused) { S.paused = false; S.resumedAt = d.at; S.anchors.push({ frame: S.frames, wall: d.at }); }
      S.expectIdx = null; postMessage({ type: 'resumed' });
    } else if (d.type === 'newport') { // re-acquired microphone after interruption
      S.expectIdx = null;
      d.port.onmessage = (m) => { S.chain = (S.chain || Promise.resolve()).then(() => onFrame(m.data)); };
    } else if (d.type === 'stop') {
      await (S.chain || Promise.resolve());
      for (const ev of S.seg.flush(S.frames)) await handleEvent(ev);
      if (!S.paused) { S.recordingMs += d.at - S.resumedAt; S.paused = true; }
      await heartbeat(); S.stopped = true; clearInterval(S.hbTimer);
      await pumpUploads();
      postMessage({ type: 'stopped' });
    } else if (d.type === 'upload-now') { pumpUploads(); }
    else if (d.type === 'recover') { postMessage({ type: 'recovered', sessionId: d.sessionId, result: await recover(d.sessionId) }); }
  } catch (err) {
    postMessage({ type: 'error', error: String(err?.stack || err) });
    if (S) logEvent(S.id, 'worker_error', { err: String(err) });
  }
};
