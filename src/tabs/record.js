// T1: 6-hour background recording soak test (capture + VAD + segmentation + storage + interruptions + crash recovery + optional live upload).
import { h, fmtDur, fmtBytes, pct, download, verdict, statBox } from '../ui.js';
import { put, get, all, bySession, logEvent, deleteSessionData } from '../lib/db.js';
import { DEFAULT_SEG_CONFIG } from '../lib/segmenter.js';
import { getSettings } from '../settings.js';
import { decodeWav, encodeWav } from '../lib/wav.js';
import { loadSessionAudio } from '../lib/session-audio.js';

const BASE = new URL('./', location.href).href;
let R = null; // live recording state (survives tab switches)

export async function checkCrashedSessions() {
  const sessions = (await all('sessions')).filter((s) => s.status === 'recording' && s.kind === 'record');
  if (!sessions.length || R) return null;
  const msgs = [];
  for (const s of sessions) {
    const w = new Worker(new URL('../workers/recorder.worker.js', import.meta.url), { type: 'module' });
    const res = await new Promise((r) => { w.onmessage = (e) => e.data.type === 'recovered' && r(e.data.result); w.postMessage({ type: 'recover', sessionId: s.id }); setTimeout(() => r(null), 15000); });
    w.terminate();
    s.status = 'crashed'; s.endedAt = s.lastHeartbeat || s.startedAt; s.recovery = res;
    await put('sessions', s);
    await logEvent(s.id, 'unclean_termination_detected', { lastHeartbeat: s.lastHeartbeat, recovered: res });
    msgs.push(`Session "${s.name}" ended unexpectedly (last heartbeat ${new Date(s.lastHeartbeat || s.startedAt).toLocaleTimeString()}). ${res ? res.filter((x) => x.status === 'saved').length + ' in-progress snippet(s) recovered.' : 'Recovery did not finish.'} Its report in T1 shows what survived.`);
  }
  return h('div', {}, h('b', {}, 'Crash recovery test: '), msgs.join(' '));
}

async function startRecording(opts, ui) {
  const settings = await getSettings();
  const id = 's' + Date.now().toString(36);
  const sess = { id, kind: 'record', name: opts.name || new Date().toLocaleString(), startedAt: Date.now(), status: 'recording', segConfig: opts.seg, constraints: opts.constraints, groqUpload: opts.upload, ua: navigator.userAgent };
  await put('sessions', sess);
  try { sess.persisted = await navigator.storage.persist(); } catch {}
  const est = await navigator.storage.estimate().catch(() => ({}));
  sess.storageAtStart = est; await put('sessions', sess);

  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, ...opts.constraints } });
  let ctx; try { ctx = new AudioContext({ sampleRate: 16000, latencyHint: 'playback' }); } catch { ctx = new AudioContext({ latencyHint: 'playback' }); }
  await ctx.audioWorklet.addModule(BASE + 'capture-worklet.js');
  const node = new AudioWorkletNode(ctx, 'capture-processor', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  const mute = ctx.createGain(); mute.gain.value = 0; node.connect(mute).connect(ctx.destination); // keep the graph pulled
  let src = ctx.createMediaStreamSource(stream); src.connect(node);

  const worker = new Worker(new URL('../workers/recorder.worker.js', import.meta.url), { type: 'module' });
  const ch = new MessageChannel();
  node.port.postMessage({ port: ch.port1 }, [ch.port1]);
  const captureStart = Date.now(); // frames start flowing now (the worker queues them while the VAD model loads)
  R = { id, sess, stream, ctx, node, src, worker, started: Date.now(), paused: false, live: {}, level: 0, wakeLock: null, listeners: [], ui, reacquiring: false };
  node.port.onmessage = (e) => { if (e.data.level != null) R.level = e.data.level; };
  worker.onmessage = (e) => onWorkerMsg(e.data);
  worker.postMessage({ type: 'start', at: captureStart, keepDiscarded: !!opts.keepDiscarded, sessionId: id, base: BASE, port: ch.port2, segConfig: opts.seg, groq: opts.upload ? { enabled: true, key: settings.groqKey, model: settings.asrModel, language: settings.asrLanguage, prompt: settings.asrPrompt } : { enabled: false } }, [ch.port2]);
  await logEvent(id, 'start', { ctxRate: ctx.sampleRate, track: stream.getAudioTracks()[0].getSettings(), visibility: document.visibilityState });
  attachMonitors();
  if (opts.wakeLock) acquireWakeLock();
  if ('mediaSession' in navigator) { navigator.mediaSession.metadata = new MediaMetadata({ title: 'Recording meeting (test)', artist: 'Phase 0 Test Kit' }); navigator.mediaSession.playbackState = 'playing'; }
}

function onWorkerMsg(d) {
  if (!R) return;
  if (d.type === 'live') R.live = d;
  if (d.type === 'heartbeat') R.hb = d.hb;
  if (d.type === 'error') { logEvent(R.id, 'worker_error_msg', { err: d.error }); R.ui?.error(d.error); }
  if (d.type === 'stopped') R.onStopped?.();
}

function on(target, ev, fn) { target.addEventListener(ev, fn); R.listeners.push([target, ev, fn]); }
function attachMonitors() {
  const L = (type, data) => logEvent(R.id, type, data);
  on(document, 'visibilitychange', () => { L('visibility', { state: document.visibilityState }); if (document.visibilityState === 'visible') { if (R.ctx.state !== 'running') R.ctx.resume().catch(() => {}); if (R.wantWake && !R.wakeLock) acquireWakeLock(); } });
  on(document, 'freeze', () => L('page_freeze'));
  on(document, 'resume', () => L('page_resume'));
  on(window, 'pagehide', (e) => L('pagehide', { persisted: e.persisted }));
  on(window, 'online', () => L('online'));
  on(window, 'offline', () => L('offline'));
  on(navigator.mediaDevices, 'devicechange', () => L('devicechange'));
  R.ctx.onstatechange = () => { L('audiocontext_state', { state: R.ctx.state }); if (R.ctx.state === 'running') return; if (!R.paused) R.ctx.resume().catch(() => {}); };
  watchTrack(R.stream.getAudioTracks()[0]);
  // battery & storage sampling every 60 s
  const sample = async () => {
    const d = {}; try { const b = await navigator.getBattery(); d.level = b.level; d.charging = b.charging; } catch {}
    try { const e = await navigator.storage.estimate(); d.usage = e.usage; d.quota = e.quota; } catch {}
    d.visibility = document.visibilityState; d.ctx = R.ctx.state; d.track = R.stream.getAudioTracks()[0]?.readyState; d.muted = R.stream.getAudioTracks()[0]?.muted;
    L('sample', d);
    if (d.quota && d.quota - d.usage < 300e6) L('storage_low', { free: d.quota - d.usage });
  };
  sample(); R.sampleTimer = setInterval(sample, 60000);
}
function watchTrack(track) {
  track.onmute = () => { logEvent(R.id, 'track_mute'); R.worker.postMessage({ type: 'interrupted', at: Date.now() }); };
  track.onunmute = () => { logEvent(R.id, 'track_unmute'); if (!R.paused) R.worker.postMessage({ type: 'resume', at: Date.now() }); };
  track.onended = () => { logEvent(R.id, 'track_ended'); R.worker.postMessage({ type: 'interrupted', at: Date.now() }); reacquire(); };
}
async function reacquire(attempt = 1) {
  if (!R || R.reacquiring && attempt === 1) return;
  R.reacquiring = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, ...R.sess.constraints } });
    R.src.disconnect(); R.stream = stream; R.src = R.ctx.createMediaStreamSource(stream); R.src.connect(R.node);
    watchTrack(stream.getAudioTracks()[0]);
    R.worker.postMessage({ type: 'resume', at: Date.now() });
    await logEvent(R.id, 'mic_reacquired', { attempt, visibility: document.visibilityState });
    R.reacquiring = false;
  } catch (e) {
    await logEvent(R.id, 'mic_reacquire_failed', { attempt, err: String(e), visibility: document.visibilityState });
    if (attempt < 120) setTimeout(() => reacquire(attempt + 1), 5000); else R.reacquiring = false;
  }
}
async function acquireWakeLock() {
  R.wantWake = true;
  try { R.wakeLock = await navigator.wakeLock.request('screen'); R.wakeLock.onrelease = () => { logEvent(R?.id, 'wakelock_released'); if (R) R.wakeLock = null; }; logEvent(R.id, 'wakelock_acquired'); }
  catch (e) { logEvent(R.id, 'wakelock_failed', { err: String(e) }); }
}
function pauseResume() {
  if (!R) return;
  R.paused = !R.paused;
  R.node.port.postMessage({ paused: R.paused });
  R.worker.postMessage({ type: R.paused ? 'pause' : 'resume', at: Date.now() });
  logEvent(R.id, R.paused ? 'user_pause' : 'user_resume');
}
async function stopRecording() {
  if (!R) return;
  const r = R;
  await new Promise((res) => { r.onStopped = res; r.worker.postMessage({ type: 'stop', at: Date.now() }); setTimeout(res, 60000); });
  await logEvent(r.id, 'stop');
  r.listeners.forEach(([t, e, f]) => t.removeEventListener(e, f)); clearInterval(r.sampleTimer);
  r.stream.getTracks().forEach((t) => t.stop()); r.ctx.close(); r.wakeLock?.release?.();
  const s = await get('sessions', r.id); s.status = 'ended'; s.endedAt = Date.now(); await put('sessions', s);
  setTimeout(() => r.worker.terminate(), 120000); // let pending uploads finish
  R = null;
}

// ---------------- report ----------------
export async function buildReport(id) {
  const s = await get('sessions', id);
  const hbs = (await bySession('heartbeats', id)).sort((a, b) => a.t - b.t);
  const ev = (await bySession('events', id)).sort((a, b) => a.t - b.t);
  const sn = (await bySession('snippets', id)).sort((a, b) => a.index - b.index);
  const last = hbs[hbs.length - 1] || {};
  const end = s.endedAt || last.t || Date.now();
  // gaps: audio lagging behind un-paused wall time between heartbeats
  const gaps = [], stalls = [];
  for (let i = 1; i < hbs.length; i++) {
    const a = hbs[i - 1], b = hbs[i];
    const lost = (b.expectedMs - a.expectedMs) - (b.audioMs - a.audioMs);
    if (lost > 1500) gaps.push({ at: a.t, lostMs: lost });
    if (b.t - a.t > 30000) stalls.push({ at: a.t, ms: b.t - a.t });
  }
  const samples = ev.filter((e) => e.type === 'sample' && e.level != null);
  const unplugged = samples.filter((x) => !x.charging);
  let drainPerHour = null;
  if (unplugged.length >= 2) { const a = unplugged[0], b = unplugged[unplugged.length - 1]; if (b.t > a.t) drainPerHour = (a.level - b.level) / ((b.t - a.t) / 3600e3); }
  const saved = sn.filter((x) => x.status === 'saved');
  const durs = saved.map((x) => x.durationMs);
  const hiddenMs = (() => { let t = 0, since = null; for (const e of ev) { if (e.type === 'visibility') { if (e.state === 'hidden') since = e.t; else if (since) { t += e.t - since; since = null; } } } if (since) t += end - since; return t; })();
  const count = (t) => ev.filter((e) => e.type === t).length;
  const vadAvg = hbs.length ? hbs.reduce((a, b) => a + (b.vadMsAvg || 0), 0) / hbs.length : null;
  const coverage = last.expectedMs ? last.audioMs / last.expectedMs : null;
  const maxGap = Math.max(0, ...gaps.map((g) => g.lostMs));
  const asr = { done: sn.filter((x) => x.asr === 'done').length, pending: sn.filter((x) => x.asr && x.asr !== 'done').length, r429: count('asr_429'), errors: count('asr_error') };
  const r = {
    session: s, wallMs: end - s.startedAt, recordedMs: last.expectedMs, audioMs: last.audioMs, coverage, gaps, stalls, maxGapMs: maxGap,
    snippets: { saved: saved.length, discarded: sn.filter((x) => x.status === 'discarded').length, recovered: sn.filter((x) => x.recovered).length, lost: sn.filter((x) => x.status === 'lost').length, minMs: Math.min(...durs), avgMs: durs.reduce((a, b) => a + b, 0) / (durs.length || 1), maxMs: Math.max(0, ...durs), reasons: saved.reduce((m, x) => ((m[x.reason] = (m[x.reason] || 0) + 1), m), {}) },
    speechSavedMs: durs.reduce((a, b) => a + b, 0), hiddenMs, batteryStart: samples[0]?.level, batteryEnd: samples[samples.length - 1]?.level, drainPerHour, charging: samples.some((x) => x.charging),
    vadMsPerFrame: vadAvg, vadCpu: vadAvg != null ? vadAvg / 32 : null, storageUsed: last.storageUsage, storageQuota: last.storageQuota,
    events: Object.fromEntries([...new Set(ev.map((e) => e.type))].map((t) => [t, count(t)])), asr, crashed: s.status === 'crashed',
  };
  const H = 3600e3;
  r.checks = [
    ['Session length ≥ 6 h (wall clock)', fmtDur(r.wallMs), r.wallMs >= 6 * H, r.wallMs < 6 * H],
    ['Audio coverage while recording ≥ 99.5%', pct(coverage, 2), coverage >= 0.995],
    ['No single capture gap > 5 s', `${gaps.length} gaps, max ${(maxGap / 1000).toFixed(1)} s`, maxGap <= 5000],
    ['Screen-off / backgrounded time', fmtDur(hiddenMs), hiddenMs >= 0.5 * r.wallMs, true],
    ['Worker heartbeat never stalled > 30 s', `${stalls.length} stalls`, !stalls.length],
    ['Battery drain ≤ 6.5%/h on battery (≈ ≤ 40% in 6 h)', drainPerHour == null ? (r.charging ? 'charging the whole time' : 'n/a') : pct(drainPerHour) + '/h', drainPerHour != null && drainPerHour <= 0.065, drainPerHour == null],
    ['VAD CPU cost < 10% of one core (battery result matters more)', pct(r.vadCpu), r.vadCpu != null && r.vadCpu < 0.1, r.vadCpu != null && r.vadCpu < 0.2],
    ['Persistent storage granted (else Android may clear audio when low on space; install to home screen)', String(!!s.persisted), !!s.persisted, true],
    ['Speech detection: little real speech discarded (listen to DISCARDED clips to confirm)', `${r.snippets.discarded} discarded, ${(sn.filter((x) => x.status === 'saved').reduce((a, x) => a + (x.speechMs || 0), 0) / 1000).toFixed(1)} s clear speech in ${(r.speechSavedMs / 1000).toFixed(1)} s saved`, r.snippets.discarded <= Math.max(2, r.snippets.saved * 0.2), true],
    ['Every snippet ≤ 45 s', `${(r.snippets.maxMs / 1000).toFixed(1)} s max, ${(r.snippets.avgMs / 1000).toFixed(1)} s avg`, r.snippets.maxMs <= 45100],
    ['No snippets lost', `${r.snippets.lost} lost, ${r.snippets.recovered} recovered`, r.snippets.lost === 0],
    ['Interruptions handled (mute/ended → resumed)', `${count('track_mute') + count('track_ended')} interruptions, ${count('mic_reacquired') + count('track_unmute')} resumes, ${count('mic_reacquire_failed')} failed re-acquires`, count('mic_reacquire_failed') === 0, count('track_mute') + count('track_ended') === 0],
    ['Session ended cleanly (or crash was recovered)', r.crashed ? 'crashed → recovered' : s.status, !r.crashed, r.crashed],
  ];
  if (s.groqUpload) r.checks.push(['Live upload: all snippets transcribed', `${asr.done}/${saved.length} done, ${asr.pending} pending, ${asr.r429}×429, ${asr.errors} errors`, asr.pending === 0 && asr.done === saved.length]);
  return r;
}

function reportView(r, refresh) {
  const s = r.session;
  return h('div', { class: 'card' },
    h('h2', {}, `Report · ${s.name}`), h('p', { class: 'mut' }, `${s.status} · started ${new Date(s.startedAt).toLocaleString()} · ${s.ua?.match(/Android [^;)]+|iPhone OS [^ ]+|Windows NT [^;)]+|Mac OS X [^;)]+/)?.[0] || ''}`),
    h('table', {}, h('tbody', {}, r.checks.map(([n, v, ok, warn]) => h('tr', {}, h('td', {}, n), h('td', {}, v), h('td', {}, verdict(ok, !ok && warn)))))),
    h('h3', {}, 'Details'),
    h('div', { class: 'stats' }, statBox('speech saved', fmtDur(r.speechSavedMs)), statBox('snippets saved', r.snippets.saved), statBox('silence/blips discarded', r.snippets.discarded), statBox('storage used', fmtBytes(r.storageUsed)), statBox('battery', r.batteryStart != null ? `${Math.round(r.batteryStart * 100)}→${Math.round(r.batteryEnd * 100)}%` : '–'), statBox('split reasons', Object.entries(r.snippets.reasons).map(([k, v]) => `${k}:${v}`).join(' '))),
    h('details', {}, h('summary', {}, 'Event counts'), h('pre', {}, JSON.stringify(r.events, null, 1))),
    h('div', { class: 'row' },
      h('button', { class: 'btn sec', onclick: async () => download(`t1-report-${s.id}.json`, JSON.stringify({ report: r, heartbeats: await bySession('heartbeats', s.id), events: await bySession('events', s.id), snippets: await bySession('snippets', s.id), transcripts: await bySession('transcripts', s.id) }, null, 1), 'application/json') }, 'Export full report JSON'),
      h('button', { class: 'btn sec', onclick: async () => { const a = await loadSessionAudio(s.id, 120); download(`speech-${s.id}.wav`, encodeWav(a.samples), 'audio/wav'); download(`speech-${s.id}-map.json`, JSON.stringify(a.map, null, 1)); } }, 'Download speech audio (≤2 h, one WAV)'),
      h('button', { class: 'btn sec', onclick: async (e) => snippetList(s.id, e.target.closest('.card')) }, 'Browse snippets'),
      h('button', { class: 'btn danger', onclick: async () => { if (!confirm('Delete this session, its audio and logs?')) return; const root = await navigator.storage.getDirectory(); await (await root.getDirectoryHandle('sessions', { create: true })).removeEntry(s.id, { recursive: true }).catch(() => {}); await deleteSessionData(s.id); refresh(); } }, 'Delete session')));
}
async function snippetList(id, card) {
  const sn = (await bySession('snippets', id)).filter((x) => x.status === 'saved' || x.kept).sort((a, b) => a.index - b.index);
  const tr = Object.fromEntries((await bySession('transcripts', id)).map((t) => [t.id, t]));
  const root = await navigator.storage.getDirectory(); const dir = await (await root.getDirectoryHandle('sessions')).getDirectoryHandle(id);
  card.append(h('table', {}, h('tbody', {}, sn.slice(-300).map((x) => h('tr', {},
    h('td', {}, '#' + x.index), h('td', {}, new Date(x.wallStart).toLocaleTimeString()), h('td', {}, (x.durationMs / 1000).toFixed(1) + 's ' + x.reason + (x.recovered ? ' (recovered)' : ''), x.status === 'discarded' ? h('div', { class: 'warn' }, 'DISCARDED – was this real speech?') : '', x.maxProb != null ? h('div', { class: 'mut' }, `speech score max ${x.maxProb} / avg ${x.meanProb}`) : ''),
    h('td', {}, x.asr ? `${x.asr}${x.asrError ? ': ' + x.asrError : ''}` : '', tr[x.id] ? h('div', {}, tr[x.id].text) : ''),
    h('td', {}, h('button', { class: 'btn sec', onclick: async (e) => { const f = await (await dir.getFileHandle(x.file)).getFile(); const a = h('audio', { controls: true, src: URL.createObjectURL(f) }); e.target.replaceWith(a); a.play(); } }, '▶')))))));
}

// ---------------- view ----------------
export async function render() {
  const settings = await getSettings();
  const seg = { ...DEFAULT_SEG_CONFIG };
  const num = (k, label) => h('label', { class: 'col' }, h('span', { class: 'mut' }, label), h('input', { type: 'number', value: seg[k], step: 'any', oninput: (e) => (seg[k] = +e.target.value) }));
  const cons = { echoCancellation: false, noiseSuppression: false, autoGainControl: true };
  const chk = (obj, k, label) => h('label', {}, h('input', { type: 'checkbox', checked: obj[k], onchange: (e) => (obj[k] = e.target.checked) }), label);
  const opts = { wakeLock: false, upload: false, keepDiscarded: true };
  const liveBox = h('div'); const reports = h('div'); const err = h('pre', { style: 'display:none' });
  const name = h('input', { type: 'text', placeholder: 'Test name, e.g. "Pixel 7 · screen off · battery"' });
  const btnStart = h('button', { class: 'btn', onclick: async () => { btnStart.disabled = true; try { await startRecording({ name: name.value, seg: { ...seg }, constraints: { ...cons }, wakeLock: opts.wakeLock, upload: opts.upload, keepDiscarded: opts.keepDiscarded }, { error: (m) => { err.style.display = ''; err.textContent = m; } }); } catch (e) { err.style.display = ''; err.textContent = String(e); btnStart.disabled = false; } update(); } }, 'Start recording');
  const btnPause = h('button', { class: 'btn sec', onclick: () => { pauseResume(); update(); } }, 'Pause');
  const btnStop = h('button', { class: 'btn danger', onclick: async () => { btnStop.disabled = true; await stopRecording(); update(); loadReports(); } }, 'End session');

  const root = h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'T1 · 6-hour background recording soak'),
      h('p', { class: 'mut' }, 'Tests PRD §3.1 and §4.1–4.2 on a real phone: continuous capture with the screen locked, voice detection, silence removal, 10–45 s snippets with 0.5 s pre-roll, crash-safe storage, interruptions (take a phone call mid-test), battery, storage and optional upload to Groq during the meeting. Leave it running for 6 h; the report gives PASS/FAIL per criterion.'),
      h('div', { class: 'row' }, name),
      h('details', {}, h('summary', {}, 'Segmentation settings'), h('div', { class: 'row' }, num('pauseSplitMs', 'pause split ms'), num('minSnippetMs', 'min snippet ms'), num('maxSnippetMs', 'max snippet ms'), num('discardSilenceMs', 'silence drop ms'), num('prerollMs', 'pre-roll ms'), num('posThreshold', 'speech prob ≥'), num('negThreshold', 'silence prob <'), num('minSpeechMs', 'min speech ms'))),
      h('details', {}, h('summary', {}, 'Microphone & behaviour'), h('div', { class: 'row' }, chk(cons, 'echoCancellation', 'echo cancellation'), chk(cons, 'noiseSuppression', 'noise suppression'), chk(cons, 'autoGainControl', 'auto gain'), chk(opts, 'wakeLock', 'keep screen on (not the real test)'), chk(opts, 'keepDiscarded', 'keep discarded clips so you can listen to them (test only)'))),
      h('div', { class: 'row' }, chk(opts, 'upload', 'Upload snippets to Groq during recording'), settings.groqKey ? '' : h('span', { class: 'mut' }, '(add a Groq key in Settings first)')),
      h('div', { class: 'row' }, btnStart, btnPause, btnStop), err, liveBox),
    h('div', { class: 'card' }, h('h2', {}, 'Sessions & reports'), h('p', { class: 'mut' }, 'To test crash recovery: start a session, talk, then swipe the browser away from recent apps (or reboot). Reopen this page; the banner and the session report show what was recovered.'), reports));

  function update() {
    btnStart.disabled = !!R; btnPause.disabled = !R; btnStop.disabled = !R; btnPause.textContent = R?.paused ? 'Resume' : 'Pause';
    if (!R) { liveBox.replaceChildren(); return; }
    const l = R.live, el = Date.now() - R.started;
    liveBox.replaceChildren(
      h('div', { class: 'meter' }, h('div', { style: `width:${Math.min(100, R.level * 400)}%` })),
      h('div', { class: 'stats', style: 'margin-top:8px' },
        statBox('elapsed', fmtDur(el)), statBox('audio captured', fmtDur((l.frames || 0) * 32)), statBox('speech saved', fmtDur(l.speechSavedMs)), statBox('snippets saved', l.saved ?? 0), statBox('discarded', l.discarded ?? 0),
        statBox('VAD prob', (l.prob ?? 0).toFixed(2) + (l.open ? ' ●' : '')), statBox('mic', `${R.stream.getAudioTracks()[0]?.readyState}${R.stream.getAudioTracks()[0]?.muted ? ' (muted)' : ''} · ${R.ctx.state}`),
        l.uploads && R.sess.groqUpload ? statBox('uploads done / 429 / err', `${l.uploads.done} / ${l.uploads.rateLimited} / ${l.uploads.errors}`) : ''));
  }
  async function loadReports() {
    const ss = (await all('sessions')).filter((x) => x.kind === 'record').sort((a, b) => b.startedAt - a.startedAt);
    reports.replaceChildren(...(ss.length ? [] : [h('p', { class: 'mut' }, 'No sessions yet.')]));
    for (const s of ss) {
      const box = h('div');
      reports.append(h('div', { class: 'row' }, h('button', { class: 'btn sec', onclick: async () => box.childNodes.length ? box.replaceChildren() : box.replaceChildren(reportView(await buildReport(s.id), loadReports)) }, `${s.name} · ${s.status}${s.id === R?.id ? ' (live)' : ''}`)), box);
    }
  }
  const timer = setInterval(() => { if (!document.body.contains(root)) return clearInterval(timer); update(); }, 500);
  update(); loadReports();
  return root;
}

// Debug/test hook (used by scripts/e2e.mjs to simulate interruptions).
self.__p0 = { get R() { return R; } };
