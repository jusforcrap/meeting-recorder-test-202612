// Live recording controller (main thread): mic → AudioWorklet → recorder worker; interruption handling, wake lock, crash recovery.
import { put, get, all, update, logEvent } from './lib/db.js';
import { getSettings, segConfig } from './lib/settings.js';
import { ASSET_BASE } from '../src/ui.js';
import { sessionDir } from './lib/opfs.js';
import { decodeFileTo16k } from '../src/lib/session-audio.js';

export let R = null; // current recording
const importing = new Set();
const listeners = new Set();
export const onRecordingChange = (fn) => (listeners.add(fn), () => listeners.delete(fn));
const emit = () => listeners.forEach((f) => f(R));
const ping = new BroadcastChannel('mr-pipeline');

export async function createSession({ title, participants, outputFormat, language, startedAt }) {
  const s = await getSettings();
  const id = 'm' + Date.now().toString(36);
  await put('sessions', { id, title: title || 'Meeting ' + new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), startedAt: startedAt || Date.now(), status: 'new', participants, outputFormat: outputFormat || s.outputFormat, language: language || s.language || 'auto', speakerSettings: { threshold: s.speakerThreshold, minSec: s.minSpeakerSec }, overrides: {}, merges: {}, speechMs: 0, recordedMs: 0 });
  return id;
}

export async function startRecording(sessionId) {
  if (R) throw new Error('Already recording');
  const s = await getSettings();
  try { await navigator.storage.persist(); } catch {}
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
  let ctx; try { ctx = new AudioContext({ sampleRate: 16000, latencyHint: 'playback' }); } catch { ctx = new AudioContext({ latencyHint: 'playback' }); }
  await ctx.audioWorklet.addModule(ASSET_BASE + 'capture-worklet.js');
  const node = new AudioWorkletNode(ctx, 'capture-processor', { numberOfOutputs: 1, outputChannelCount: [1] });
  const g = ctx.createGain(); g.gain.value = 0; node.connect(g).connect(ctx.destination);
  const src = ctx.createMediaStreamSource(stream); src.connect(node);
  const worker = new Worker(new URL('./workers/recorder.worker.js', import.meta.url), { type: 'module' });
  const ch = new MessageChannel(); node.port.postMessage({ port: ch.port1 }, [ch.port1]);
  const at = Date.now();
  R = { id: sessionId, stream, ctx, node, src, worker, started: at, paused: false, live: {}, level: 0, off: [], wake: null, interrupted: false };
  node.port.onmessage = (e) => { if (e.data.level != null) R && (R.level = e.data.level); };
  worker.onmessage = (e) => { const d = e.data; if (!R) return; if (d.type === 'live') R.live = d; if (d.type === 'error') logEvent(sessionId, 'recorder_error', { err: d.error }); if (d.type === 'stopped') R.onStopped?.(); };
  worker.postMessage({ type: 'start', at, sessionId, base: ASSET_BASE, port: ch.port2, segConfig: segConfig(s) }, [ch.port2]);
  let part = null;
  if (s.keepFullRecording) { try { part = startFull(); } catch (e) { logEvent(sessionId, 'full_recording_unavailable', { err: String(e) }); } }
  await update('sessions', sessionId, (x) => { x.status = 'recording'; x.lastHeartbeat = at; x.resumes = (x.resumes || 0) + (x.recordingStartedAt ? 1 : 0); x.recordingStartedAt ??= at; if (part) (x.fullParts ||= []).push(part); });
  monitors(); if (s.keepScreenOn) wakeLock();
  if ('mediaSession' in navigator) { navigator.mediaSession.metadata = new MediaMetadata({ title: 'Recording meeting', artist: 'Meeting Recorder' }); navigator.mediaSession.playbackState = 'playing'; }
  emit();
}
/** Full recording (silences included): the mic audio, compressed (Opus ≈ 14 MB/hour), streamed into the recorder worker which appends it to OPFS every 5 s.
 *  Taken from the audio graph, so it survives mic re-acquisition and keeps running (as silence) through phone-call interruptions. One file per recording run. */
function startFull() {
  const mime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m));
  if (!mime) throw new Error('no supported compressed audio format');
  const dest = R.ctx.createMediaStreamDestination(); R.src.connect(dest);
  const ext = mime.startsWith('audio/webm') ? 'webm' : mime.startsWith('audio/ogg') ? 'ogg' : 'm4a';
  const file = `full-${Date.now().toString(36)}.${ext}`;
  const rec = new MediaRecorder(dest.stream, { mimeType: mime, audioBitsPerSecond: 32000 });
  rec.ondataavailable = (e) => { if (e.data.size && R?.worker) R.worker.postMessage({ type: 'full', file, blob: e.data }); };
  rec.onerror = (e) => logEvent(R?.id, 'full_recording_error', { err: String(e.error || e) });
  rec.start(5000); R.full = { rec, dest };
  return { file, mime, startedAt: Date.now() };
}
function on(t, e, f) { t.addEventListener(e, f); R.off.push(() => t.removeEventListener(e, f)); }
function monitors() {
  on(document, 'visibilitychange', () => { if (!R) return; logEvent(R.id, 'visibility', { state: document.visibilityState }); if (document.visibilityState === 'visible') { if (R.ctx.state !== 'running') R.ctx.resume().catch(() => {}); if (R.interrupted) reacquire(); } });
  R.ctx.onstatechange = () => { if (R && !R.paused && R.ctx.state !== 'running' && R.ctx.state !== 'closed') R.ctx.resume().catch(() => {}); };
  watch(R.stream.getAudioTracks()[0]);
  const chk = async () => { try { const e = await navigator.storage.estimate(); const s = await getSettings(); if (R) { R.lowStorage = e.quota - e.usage < s.lowStorageMB * 1e6; emit(); } } catch {} };
  chk(); R.storageTimer = setInterval(chk, 60000);
}
function watch(track) {
  track.onmute = () => { if (!R) return; logEvent(R.id, 'mic_muted'); R.interrupted = true; R.worker.postMessage({ type: 'pause', at: Date.now() }); emit(); };
  track.onunmute = () => { if (!R) return; logEvent(R.id, 'mic_unmuted'); R.interrupted = false; if (!R.paused) R.worker.postMessage({ type: 'resume', at: Date.now() }); emit(); };
  track.onended = () => { if (!R) return; logEvent(R.id, 'mic_lost'); R.interrupted = true; R.worker.postMessage({ type: 'pause', at: Date.now() }); emit(); reacquire(); };
}
async function reacquire(attempt = 1) {
  if (!R || R.reacq) return; R.reacq = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
    R.src.disconnect(); R.stream.getTracks().forEach((t) => t.stop()); R.stream = stream; R.src = R.ctx.createMediaStreamSource(stream); R.src.connect(R.node); if (R.full) R.src.connect(R.full.dest); watch(stream.getAudioTracks()[0]);
    R.interrupted = false; if (!R.paused) R.worker.postMessage({ type: 'resume', at: Date.now() });
    logEvent(R.id, 'mic_reacquired', { attempt }); R.reacq = false; emit();
  } catch (e) { R.reacq = false; logEvent(R?.id, 'mic_reacquire_failed', { attempt, err: String(e) }); if (R && attempt < 60) setTimeout(() => reacquire(attempt + 1), 5000); }
}
async function wakeLock() { try { R.wake = await navigator.wakeLock.request('screen'); } catch {} }

export function togglePause() {
  if (!R) return; R.paused = !R.paused;
  R.node.port.postMessage({ paused: R.paused });
  try { if (R.full) R.paused ? R.full.rec.pause() : R.full.rec.resume(); } catch {}
  R.worker.postMessage({ type: R.paused ? 'pause' : 'resume', at: Date.now() });
  update('sessions', R.id, (x) => { x.paused = R.paused; }); emit();
}
export async function stopRecording() {
  if (!R) return; const r = R;
  if (r.full && r.full.rec.state !== 'inactive') await new Promise((res) => { r.full.rec.addEventListener('stop', res, { once: true }); r.full.rec.stop(); setTimeout(res, 5000); });
  await new Promise((res) => { r.onStopped = res; r.worker.postMessage({ type: 'stop', at: Date.now() }); setTimeout(res, 20000); });
  r.off.forEach((f) => f()); clearInterval(r.storageTimer); r.stream.getTracks().forEach((t) => t.stop()); r.ctx.close(); r.wake?.release?.(); r.worker.terminate();
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none';
  R = null;
  await update('sessions', r.id, (x) => { x.status = 'processing'; x.endedAt = Date.now(); x.paused = false; });
  ping.postMessage({ type: 'session-ended', sessionId: r.id }); emit();
}

/**
 * Import an existing recording (e.g. a phone-call file): it goes through the same speech detection, snippets,
 * transcription and speaker steps as a live meeting. The original file is kept as the meeting's full recording.
 */
export async function importRecording({ file, title, participants, outputFormat, language, onProgress = () => {} }) {
  onProgress('Reading the file…');
  const samples = await decodeFileTo16k(file);
  const durMs = Math.round(samples.length / 16);
  const startedAt = file.lastModified > durMs ? file.lastModified - durMs : Date.now() - durMs;
  const id = await createSession({ title: title || file.name.replace(/\.[^.]+$/, ''), participants, outputFormat, language, startedAt });
  importing.add(id);
  const ext = (/\.([a-z0-9]{1,5})$/i.exec(file.name)?.[1] || 'audio').toLowerCase(), name = `full-import.${ext}`;
  const w = await (await (await sessionDir(id)).getFileHandle(name, { create: true })).createWritable(); await w.write(file); await w.close();
  await update('sessions', id, (x) => { x.status = 'importing'; x.imported = file.name; x.recordingStartedAt = startedAt; x.fullParts = [{ file: name, mime: file.type, startedAt }]; });
  const s = await getSettings();
  const worker = new Worker(new URL('./workers/recorder.worker.js', import.meta.url), { type: 'module' });
  try {
    await new Promise((res, rej) => {
      worker.onmessage = (e) => { const d = e.data; if (d.type === 'progress') onProgress(`Finding speech… ${Math.round(d.done * 100)} %`); if (d.type === 'imported') res(d); if (d.type === 'error') rej(new Error(d.error)); };
      worker.postMessage({ type: 'import', sessionId: id, at: startedAt, base: ASSET_BASE, segConfig: segConfig(s), samples });
    });
  } finally { worker.terminate(); importing.delete(id); }
  await update('sessions', id, (x) => { x.status = 'processing'; x.endedAt = startedAt + durMs; });
  ping.postMessage({ type: 'session-ended', sessionId: id });
  return id;
}

/** On app start: meetings that were recording when the app died are recovered and marked "interrupted". */
export async function recoverCrashed() {
  const list = (await all('sessions')).filter((s) => (s.status === 'recording' && s.id !== R?.id) || (s.status === 'importing' && Date.now() - (s.lastHeartbeat || s.startedAt) > 120000 && !importing.has(s.id)));
  for (const s of list) {
    const w = new Worker(new URL('./workers/recorder.worker.js', import.meta.url), { type: 'module' });
    await new Promise((res) => { w.onmessage = (e) => e.data.type === 'recovered' && res(); w.postMessage({ type: 'recover', sessionId: s.id }); setTimeout(res, 15000); });
    w.terminate();
    await update('sessions', s.id, (x) => { x.status = 'interrupted'; x.interruptedAt = x.lastHeartbeat || Date.now(); });
    logEvent(s.id, 'recovered_after_crash');
  }
  return list;
}

// test hook (scripts/e2e-app.mjs simulates phone calls through it)
self.__mr = { get R() { return R; } };
