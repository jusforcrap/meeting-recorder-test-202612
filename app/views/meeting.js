// One meeting: live controls + counters while recording, transcript feed (with queued placeholders),
// speaker panel (sample playback, rename, merge), one-tap reassignment, exports and audio cleanup.
import { h, fmtDur, download } from '../../src/ui.js';
import { get, put, bySession, update, deleteSession, del } from '../lib/db.js';
import { R, startRecording, stopRecording, togglePause, onRecordingChange } from '../recording.js';
import { pipeline, pipelineStatus } from '../main.js';
import { rebuildSession } from '../lib/assembly.js';
import { sessionDir, removeSessionAudio, removeSessionAll } from '../lib/opfs.js';
import { decodeWav, encodeWav } from '../../src/lib/wav.js';
import { STATUS } from './home.js';

const COLORS = ['#1a73e8', '#e8710a', '#188038', '#d93025', '#9334e6', '#12b5cb', '#b06000', '#e52592', '#5f6368', '#7cb342'];
const clock = (ms) => new Date(ms).toTimeString().slice(0, 8);
const ASR_TEXT = { 'no-key': 'Add your Groq API key in Settings to transcribe.', 'bad-key': 'Groq rejected the API key – check it in Settings.', offline: 'Offline – transcription resumes automatically when back online.', 'rate-limited': 'Groq free-tier limit reached – resuming automatically.' };

export async function render(sid) {
  let tab = 'transcript', data = null, autoscroll = true;
  const root = h('div');
  const top = h('div'), body = h('div'); root.append(top, body);

  async function load() {
    const sess = await get('sessions', sid); if (!sess) return null;
    const snippets = (await bySession('snippets', sid)).sort((a, b) => a.index - b.index);
    const speakers = (await bySession('speakers', sid)).sort((a, b) => b.sec - a.sec);
    const blocks = (await get('blocks', sid))?.blocks || [];
    const order = [...speakers].sort((a, b) => +a.id.slice(1) - +b.id.slice(1));
    return { sess, snippets, speakers, blocks, color: (id) => COLORS[Math.max(0, order.findIndex((s) => s.id === id)) % COLORS.length] };
  }
  const nameOf = (id) => { if (id === 'pending') return data.sess.status === 'ready' ? 'Unknown' : '…'; const s = data.speakers.find((x) => x.id === id); return s?.name || (id?.startsWith('S') && id !== 'S?' ? 'Speaker ' + id.slice(1) : 'Unknown'); };

  function drawTop() {
    const { sess, snippets } = data;
    const live = R?.id === sid;
    const saved = snippets.filter((x) => x.status === 'saved');
    const transcribed = saved.filter((x) => x.asr === 'done').length, diarized = saved.filter((x) => x.diar === 'done').length;
    const [label, cls] = STATUS[sess.status] || [sess.status, ''];
    const ps = pipelineStatus;
    const issues = [];
    if (saved.length > transcribed && ASR_TEXT[ps.asr]) issues.push(ASR_TEXT[ps.asr]);
    if (saved.length > diarized && ps.diar === 'models-unavailable') issues.push(ps.diarError);
    const els = [h('div', { class: 'row', style: 'justify-content:space-between' }, h('h2', { style: 'margin:0' }, sess.title), h('span', { class: 'chip ' + (live ? 'rec' : cls) }, live ? (R.paused ? 'Paused' : '● Recording') : label)),
      h('div', { class: 'mut' }, new Date(sess.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), sess.participants?.length ? ' · ' + sess.participants.map((p) => p.name).join(', ') : '')];
    if (live) {
      const meter = h('div', { class: 'meter', style: 'margin:10px 0' }, h('div', { id: 'lvl' }));
      els.push(meter,
        R.interrupted ? h('p', { class: 'warn' }, 'Microphone interrupted (call or another app) – recording resumes automatically.') : '',
        R.lowStorage ? h('p', { class: 'fail' }, 'Storage is running low on this phone.') : '',
        h('div', { class: 'stats' }, h('div', { class: 'stat' }, h('b', { id: 'elapsed' }, fmtDur(Date.now() - (sess.recordingStartedAt || sess.startedAt))), h('span', {}, 'elapsed')),
          h('div', { class: 'stat' }, h('b', {}, fmtDur(sess.speechMs)), h('span', {}, 'speech captured')),
          h('div', { class: 'stat' }, h('b', {}, transcribed), h('span', {}, 'snippets transcribed')),
          h('div', { class: 'stat' }, h('b', {}, saved.length - transcribed), h('span', {}, 'queued'))),
        h('div', { class: 'row', style: 'margin-top:10px' },
          h('button', { class: 'btn sec big', style: 'flex:1', onclick: () => { togglePause(); refresh(); } }, R.paused ? '▶ Resume' : '❚❚ Pause'),
          h('button', { class: 'btn danger big', style: 'flex:1', onclick: async (e) => { if (!confirm('End the meeting?')) return; e.target.disabled = true; await stopRecording(); refresh(); } }, '■ End meeting')));
    } else if (sess.status === 'interrupted') {
      els.push(h('p', { class: 'warn' }, `Recording stopped unexpectedly at ${clock(sess.interruptedAt || Date.now())}. Everything up to then is saved.`),
        h('div', { class: 'row' }, h('button', { class: 'btn', onclick: async () => { try { await startRecording(sid); } catch (e) { alert(e.message); } refresh(); } }, '● Resume recording'),
          h('button', { class: 'btn sec', onclick: async () => { await update('sessions', sid, (x) => { x.status = 'processing'; x.endedAt = x.interruptedAt; }); new BroadcastChannel('mr-pipeline').postMessage({ type: 'session-ended', sessionId: sid }); refresh(); } }, 'Finish meeting')));
    } else if (sess.status === 'new') {
      els.push(h('button', { class: 'btn big full', onclick: async () => { try { await startRecording(sid); } catch (e) { alert(e.message); } refresh(); } }, '● Start recording'));
    }
    if (!live && sess.status !== 'new') {
      els.push(h('p', { class: 'mut' }, `${fmtDur(sess.recordedMs)} recorded · ${fmtDur(sess.speechMs)} speech · ${saved.length} snippets`));
      if (sess.status === 'processing' || sess.status === 'interrupted') els.push(h('p', {}, `Processing: ${transcribed}/${saved.length} transcribed, ${diarized}/${saved.length} speaker-checked. Keep the app open until it finishes.`));
    }
    if (live && saved.length > diarized) els.push(h('p', { class: 'mut' }, `Speaker detection: ${diarized}/${saved.length} snippets (labels are provisional until the meeting ends).`));
    if (issues.length) els.push(...issues.map((t) => h('p', { class: 'warn' }, t)));
    if (sess.status === 'processing' && ps.diar === 'models-unavailable') els.push(h('button', { class: 'btn sec', onclick: async () => { for (const sn of data.snippets.filter((x) => x.status === 'saved' && x.diar !== 'done')) await update('snippets', sn.id, (x) => { x.diar = 'done'; x.diarError = 'skipped'; }); pipeline.postMessage({ type: 'rebuild', sessionId: sid }); refresh(); } }, 'Finish without speaker labels'));
    els.push(h('div', { class: 'seg', style: 'margin-top:12px' }, ['transcript', 'speakers', 'export'].map((t) => h('button', { class: tab === t ? 'on' : '', onclick: () => { tab = t; drawBody(true); drawTop(); } }, t[0].toUpperCase() + t.slice(1)))));
    top.replaceChildren(h('div', { class: 'card' }, els));
  }

  async function reassign(block, to) {
    await update('sessions', sid, (x) => { x.overrides ||= {}; for (const k of block.keys) x.overrides[k] = to; });
    await rebuildSession(sid, { final: data.sess.status === 'ready' }); await refresh(true);
  }
  function drawTranscript() {
    const { blocks, snippets } = data;
    const feed = h('div', { class: 'feed' });
    if (!blocks.length && !snippets.length) feed.append(h('p', { class: 'mut' }, 'Nothing yet. Text appears here as people speak (usually within a minute).'));
    for (const b of blocks) {
      const who = h('button', { class: 'who', style: `color:${data.color(b.speakerId)}`, onclick: () => {
        const sel = h('select', { onchange: (e) => e.target.value && reassign(b, e.target.value === '__new' ? newSpeakerId() : e.target.value), onblur: () => sel.replaceWith(who) },
          h('option', { value: '' }, 'Reassign to…'), data.speakers.map((s) => h('option', { value: s.id }, nameOf(s.id))), h('option', { value: '__new' }, '+ New speaker'));
        who.replaceWith(sel); sel.focus();
      } }, nameOf(b.speakerId));
      feed.append(h('div', { class: 'blk' }, h('span', { class: 'ts' }, clock(b.start)), who, h('div', {}, b.text)));
    }
    const pend = snippets.filter((x) => x.status === 'recording' || (x.status === 'saved' && x.asr !== 'done'));
    for (const s of pend) feed.append(h('div', { class: 'ph' }, `Audio snippet #${s.index + 1} — ${s.status === 'recording' ? 'listening…' : s.asrError ? 'failed: ' + s.asrError : 'queued for transcription'}`));
    const failed = snippets.filter((x) => x.asr === 'done' && x.asrError);
    if (failed.length) feed.append(h('p', { class: 'warn' }, `${failed.length} snippet(s) could not be transcribed.`));
    return feed;
  }
  const newSpeakerId = () => { let n = 1; while (data.speakers.find((s) => s.id === 'S' + n)) n++; return 'S' + n; };
  async function playSample(sp, btn) {
    try {
      const dir = await sessionDir(sid);
      let blob = null;
      try { blob = await (await (await dir.getDirectoryHandle('samples')).getFileHandle(sp.id + '.wav')).getFile(); } catch {}
      if (!blob && sp.sample) { const sn = data.snippets.find((x) => x.id === sp.sample.snippetId); const { samples } = decodeWav(new Uint8Array(await (await (await dir.getFileHandle(sn.file)).getFile()).arrayBuffer())); blob = new Blob([encodeWav(samples.subarray(sp.sample.start * 16000, sp.sample.end * 16000))], { type: 'audio/wav' }); }
      if (!blob) return (btn.textContent = 'no clip');
      const a = new Audio(URL.createObjectURL(blob)); a.play(); btn.textContent = '■'; a.onended = () => (btn.textContent = '▶ Play');
    } catch { btn.textContent = 'no clip'; }
  }
  function drawSpeakers() {
    const { speakers } = data; const total = speakers.reduce((a, s) => a + (s.sec || 0), 0) || 1;
    if (!speakers.length) return h('p', { class: 'mut' }, 'Speakers appear here once speaker detection has processed some audio.');
    return h('div', {}, h('p', { class: 'mut' }, 'Play a clip to hear who it is, then type their name. Every line updates instantly. If one person appears twice, merge them.'),
      speakers.map((sp) => h('div', { class: 'spk' }, h('span', { class: 'dot', style: `background:${data.color(sp.id)}` }),
        h('input', { type: 'text', value: sp.name || '', placeholder: nameOf(sp.id), style: 'flex:1;min-width:120px', onchange: async (e) => { await update('speakers', `${sid}:${sp.id}`, (x) => { x.name = e.target.value.trim(); }); refresh(true); } }),
        h('span', { class: 'mut' }, `${Math.round(((sp.sec || 0) / total) * 100)}%`),
        h('button', { class: 'btn sec', onclick: (e) => playSample(sp, e.target) }, '▶ Play'),
        speakers.length > 1 ? h('select', { onchange: async (e) => { if (!e.target.value) return; await update('sessions', sid, (x) => { x.merges ||= {}; x.merges[sp.id] = e.target.value; }); await del('speakers', `${sid}:${sp.id}`); await rebuildSession(sid, { final: data.sess.status === 'ready' }); refresh(true); } },
          h('option', { value: '' }, 'Merge into…'), speakers.filter((o) => o.id !== sp.id).map((o) => h('option', { value: o.id }, nameOf(o.id)))) : '')));
  }
  function exportText() { return data.blocks.map((b) => `[${clock(b.start)}] ${nameOf(b.speakerId)}: ${b.text}`).join('\n'); }
  function drawExport() {
    const { sess } = data; const base = sess.title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'meeting';
    const md = () => `# ${sess.title}\n\n${new Date(sess.startedAt).toLocaleString()} · ${fmtDur(sess.recordedMs)}\n\n` + data.blocks.map((b) => `**${nameOf(b.speakerId)}** \`${clock(b.start)}\`  \n${b.text}\n`).join('\n');
    const json = () => JSON.stringify({ title: sess.title, startedAt: new Date(sess.startedAt).toISOString(), durationMs: sess.recordedMs, outputFormat: sess.outputFormat, participants: sess.participants?.map((p) => p.name), speakers: data.speakers.map((s) => ({ id: s.id, name: nameOf(s.id), speechSec: Math.round(s.sec || 0) })), blocks: data.blocks.map((b) => ({ time: new Date(b.start).toISOString(), speaker: nameOf(b.speakerId), speakerId: b.speakerId, text: b.text })) }, null, 2);
    const ready = sess.status === 'ready';
    return h('div', {},
      !ready ? h('p', { class: 'warn' }, 'Processing is not finished yet; exports contain what is ready so far.') : '',
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => download(base + '.txt', exportText(), 'text/plain') }, '.txt'),
        h('button', { class: 'btn', onclick: () => download(base + '.md', md(), 'text/markdown') }, '.md'),
        h('button', { class: 'btn', onclick: () => download(base + '.json', json(), 'application/json') }, '.json'),
        h('button', { class: 'btn sec', onclick: async (e) => { await navigator.clipboard.writeText(exportText()); e.target.textContent = 'Copied ✓'; } }, 'Copy text'),
        navigator.share ? h('button', { class: 'btn sec', onclick: () => navigator.share({ title: sess.title, text: exportText() }).catch(() => {}) }, 'Share…') : ''),
      h('h3', {}, 'Storage'),
      sess.audioDeleted ? h('p', { class: 'mut' }, 'Raw audio deleted; transcript and speaker clips kept.') :
        h('button', { class: 'btn sec', disabled: !ready, onclick: async () => { if (!confirm('Delete the raw audio of this meeting? The transcript and short speaker clips are kept. This cannot be undone.')) return; await removeSessionAudio(sid); await update('sessions', sid, (x) => { x.audioDeleted = true; }); refresh(true); } }, 'Delete raw audio (keep transcript)'),
      !ready && !sess.audioDeleted ? h('p', { class: 'mut' }, 'Available once processing has finished.') : '',
      h('p', {}, h('button', { class: 'btn danger', disabled: R?.id === sid, onclick: async () => { if (!confirm('Delete this meeting completely?')) return; await removeSessionAll(sid); await deleteSession(sid); location.hash = '#/'; } }, 'Delete meeting')));
  }
  function drawBody(force) {
    if (!force && root.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName)) return; // don't disturb typing
    const nearBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 80;
    const content = tab === 'transcript' ? drawTranscript() : tab === 'speakers' ? drawSpeakers() : drawExport();
    body.replaceChildren(h('div', { class: 'card' }, content));
    if (tab === 'transcript' && R?.id === sid && nearBottom && autoscroll) window.scrollTo(0, document.body.scrollHeight);
  }
  async function refresh(force = false) {
    data = await load(); if (!data) { root.replaceChildren(h('p', {}, 'Meeting not found.')); return; }
    if (!(root.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName)) || force) drawTop();
    drawBody(force);
  }
  await refresh(true);
  const slow = setInterval(() => refresh(), 2000);
  const fast = setInterval(() => { const l = document.getElementById('lvl'); if (l && R) l.style.width = Math.min(100, R.level * 400) + '%'; const el = document.getElementById('elapsed'); if (el && data) el.textContent = fmtDur(Date.now() - (data.sess.recordingStartedAt || data.sess.startedAt)); }, 200);
  const onSess = (e) => e.detail === sid && refresh();
  window.addEventListener('mr-session', onSess);
  const offRec = onRecordingChange(() => refresh(true));
  return { el: root, cleanup: () => { clearInterval(slow); clearInterval(fast); window.removeEventListener('mr-session', onSess); offRec(); } };
}
