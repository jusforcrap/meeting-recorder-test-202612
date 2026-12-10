// T2: Hinglish transcription bake-off on Groq's free tier + CORS + rate-limit behaviour.
import { h, download, pct, verdict } from '../ui.js';
import { all, put } from '../lib/db.js';
import { getSettings } from '../settings.js';
import { transcribe, transliterate, withRetry } from '../lib/groq.js';
import { chunkAudio } from '../lib/chunker.js';
import { encodeWav } from '../lib/wav.js';
import { wer, cer } from '../lib/metrics.js';
import { loadSessionAudio, decodeFileTo16k } from '../lib/session-audio.js';

export const MODES = [
  { id: 'v3-hi', label: 'large-v3 · language=hi', model: 'whisper-large-v3', language: 'hi', ref: 'native', on: true },
  { id: 'v3-auto', label: 'large-v3 · auto language', model: 'whisper-large-v3', ref: 'native', on: true },
  { id: 'v3-hi-prompt', label: 'large-v3 · hi + Hinglish prompt', model: 'whisper-large-v3', language: 'hi', prompt: true, ref: 'native', on: true },
  { id: 'turbo-hi', label: 'large-v3-turbo · hi', model: 'whisper-large-v3-turbo', language: 'hi', ref: 'native', on: true },
  { id: 'v3-en-prompt', label: 'large-v3 · en + Hinglish prompt (romanised attempt)', model: 'whisper-large-v3', language: 'en', prompt: true, ref: 'roman', on: true },
  { id: 'v3-hi-roman', label: 'large-v3 · hi → LLM romanisation', model: 'whisper-large-v3', language: 'hi', prompt: true, translit: true, ref: 'roman', on: true },
  { id: 'v3-translate', label: 'large-v3 · translate → English', model: 'whisper-large-v3', translate: true, ref: 'english', on: true },
];

/** Transcribe audio (Float32 16 kHz) with one mode. Returns { text, words, chunks, stats }. */
export async function runMode(mode, samples, settings, log = () => {}) {
  const chunks = chunkAudio(samples);
  const out = { mode: mode.id, text: '', words: [], chunks: [], requests: 0, retries: 0, r429: 0, latencyMs: 0, audioSec: samples.length / 16000, errors: [], headers: null, wordTimestamps: false };
  for (const [i, c] of chunks.entries()) {
    const blob = new Blob([encodeWav(c.samples)], { type: 'audio/wav' });
    const r = await withRetry(() => transcribe({ key: settings.groqKey, blob, model: mode.model, language: mode.language, prompt: mode.prompt ? settings.asrPrompt : undefined, translate: mode.translate }), {
      onWait: (ms, a, res) => { out.retries++; if (res.status === 429) out.r429++; log(`${mode.id} chunk ${i + 1}: ${res.status || 'network error'} → retry in ${(ms / 1000).toFixed(1)} s`); },
    });
    out.requests += r.attempts; out.latencyMs += r.ms; out.headers = r.headers;
    if (!r.ok) { out.errors.push({ chunk: i, status: r.status, text: r.text, networkError: r.networkError }); log(`${mode.id} chunk ${i + 1} FAILED: ${r.status} ${r.text || ''}`); continue; }
    let text = r.json.text || '';
    if (mode.translit && text.trim()) {
      const t = await withRetry(() => transliterate({ key: settings.groqKey, text, model: settings.llmModel }), { onWait: (ms) => log(`romanise chunk ${i + 1}: retry in ${(ms / 1000).toFixed(1)} s`) });
      if (t.ok) text = t.textOut; else out.errors.push({ chunk: i, stage: 'transliterate', status: t.status, text: t.text });
    }
    const words = (r.json.words || []).map((w) => ({ word: w.word, start: w.start + c.start, end: w.end + c.start }));
    if (words.length) out.wordTimestamps = true;
    out.words.push(...words); out.chunks.push({ start: c.start, end: c.end, text, raw: r.json.text, language: r.json.language });
    out.text += (out.text ? ' ' : '') + text.trim();
    log(`${mode.id} chunk ${i + 1}/${chunks.length} ok (${(r.ms / 1000).toFixed(1)} s)`);
  }
  out.rtf = out.latencyMs / 1000 / out.audioSec;
  return out;
}

export async function render() {
  const settings = await getSettings();
  const modes = MODES.map((m) => ({ ...m }));
  let audio = null, audioName = '';
  const logBox = h('pre', {}, ''); const log = (m) => { logBox.textContent += m + '\n'; logBox.scrollTop = 1e9; };
  const results = h('div');
  const refs = { native: h('textarea', { placeholder: 'Reference transcript as spoken, Devanagari for Hindi + Latin for English words (for WER/CER of native-script modes)' }), roman: h('textarea', { placeholder: 'Reference in Romanised Hinglish (e.g. "haan main kal report bhej dunga, okay?")' }), english: h('textarea', { placeholder: 'Reference English translation' }) };
  const sessSel = h('select', {}, h('option', { value: '' }, '— or use a T1 recorded session —'));
  (await all('sessions')).filter((s) => s.kind === 'record').forEach((s) => sessSel.append(h('option', { value: s.id }, s.name)));
  const info = h('span', { class: 'mut' }, 'No audio loaded');
  const setAudio = (s, name) => { audio = s; audioName = name; info.textContent = `${name}: ${(s.length / 16000 / 60).toFixed(1)} min of audio`; };

  async function run() {
    if (!settings.groqKey) return log('Add your Groq API key in Settings first.');
    if (!audio) return log('Load an audio file first.');
    results.replaceChildren(); const rows = []; const runId = 't2-' + Date.now();
    const save = () => put('results', { id: runId, kind: 'T2 transcription', t: Date.now(), title: `${audioName}: ${rows.length} mode(s)`, data: { audio: audioName, refs: Object.fromEntries(Object.entries(refs).map(([k, v]) => [k, v.value])), results: rows } });
    for (const m of modes.filter((x) => x.on)) {
      log(`▶ ${m.label}`);
      const r = await runMode(m, audio, settings, log);
      const ref = refs[m.ref].value.trim();
      r.wer = ref ? wer(ref, r.text) : null; r.cer = ref ? cer(ref, r.text) : null;
      rows.push(r); await save();
      results.append(h('details', {}, h('summary', {}, `${m.label}: ${r.wer != null ? 'WER ' + pct(r.wer) + ' · CER ' + pct(r.cer) : 'no reference'} · RTF ${r.rtf.toFixed(3)} · ${r.errors.length} errors`), h('pre', {}, r.text)));
    }
    const corsOk = rows.some((r) => r.chunks.length > 0);
    const headersSeen = rows.find((r) => r.headers && Object.keys(r.headers).length)?.headers;
    const best = rows.filter((r) => r.wer != null).sort((a, b) => a.wer - b.wer)[0];
    const summary = h('div', { class: 'card' }, h('h2', {}, 'Summary'),
      h('table', {}, h('thead', {}, h('tr', {}, ['Mode', 'WER', 'CER', 'RTF', 'Word timestamps', '429s', 'Errors'].map((x) => h('th', {}, x)))),
        h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, MODES.find((m) => m.id === r.mode).label), h('td', {}, pct(r.wer)), h('td', {}, pct(r.cer)), h('td', {}, r.rtf.toFixed(3)), h('td', {}, r.wordTimestamps ? 'yes' : 'no'), h('td', {}, r.r429), h('td', {}, r.errors.length))))),
      h('table', {}, h('tbody', {},
        h('tr', {}, h('td', {}, 'Browser can call Groq directly (CORS) – no proxy needed'), h('td', {}, corsOk ? 'yes' : 'network/CORS errors'), h('td', {}, verdict(corsOk))),
        h('tr', {}, h('td', {}, 'Rate-limit headers readable from browser'), h('td', {}, headersSeen ? Object.keys(headersSeen).join(', ') : 'none visible'), h('td', {}, verdict(!!headersSeen, true))),
        h('tr', {}, h('td', {}, 'Best mode WER ≤ 25% (proposed target)'), h('td', {}, best ? `${MODES.find((m) => m.id === best.mode).label}: ${pct(best.wer)}` : 'add a reference transcript'), h('td', {}, verdict(best && best.wer <= 0.25, !best))),
        h('tr', {}, h('td', {}, 'Throughput fast enough (RTF < 0.2 → 4 h speech in < 1 h)'), h('td', {}, rows.map((r) => r.rtf.toFixed(3)).join(' / ')), h('td', {}, verdict(rows.every((r) => r.rtf < 0.2)))))),
      h('button', { class: 'btn sec', onclick: () => download(`t2-asr-${Date.now()}.json`, JSON.stringify({ audio: audioName, refs: Object.fromEntries(Object.entries(refs).map(([k, v]) => [k, v.value])), results: rows }, null, 1)) }, 'Export results JSON'));
    results.prepend(summary);
  }

  async function quotaProbe(n) {
    if (!settings.groqKey || !audio) return log('Need Groq key and audio.');
    const clip = audio.subarray(0, Math.min(audio.length, 30 * 16000));
    const blob = new Blob([encodeWav(clip)], { type: 'audio/wav' });
    log(`Quota probe: sending the same ${(clip.length / 16000).toFixed(0)} s clip up to ${n} times with no delay (uses ~${(n * clip.length / 16000 / 60).toFixed(0)} min of your hourly quota)…`);
    let sec = 0;
    for (let i = 0; i < n; i++) {
      const r = await transcribe({ key: settings.groqKey, blob, model: 'whisper-large-v3-turbo', words: false });
      if (r.ok) { sec += clip.length / 16000; continue; }
      log(`Request ${i + 1}: HTTP ${r.status} after ${sec.toFixed(0)} audio-seconds. retry-after: ${r.retryAfterMs != null ? (r.retryAfterMs / 1000).toFixed(1) + ' s' : 'n/a'}\nheaders: ${JSON.stringify(r.headers)}\nbody: ${r.text}`);
      return;
    }
    log(`No limit hit after ${n} requests (${sec.toFixed(0)} audio-seconds).`);
  }

  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'T2 · Hinglish transcription bake-off (Groq free tier)'),
      h('p', { class: 'mut' }, 'Use a real 10–30 min recording of your kind of meeting and type (or paste) a correct transcript of it. Each mode is scored by word and character error rate. For speed, the RTF (processing time ÷ audio length) must be well under 1, since speech is uploaded during the meeting. Short on time? Use a 3–5 min clip and a reference for that.'),
      h('div', { class: 'row' }, h('input', { type: 'file', accept: 'audio/*,video/*', onchange: async (e) => { const f = e.target.files[0]; if (f) { info.textContent = 'Decoding…'; setAudio(await decodeFileTo16k(f), f.name); } } }), sessSel,
        h('button', { class: 'btn sec', onclick: async () => sessSel.value && setAudio((await loadSessionAudio(sessSel.value, 30)).samples, 'session ' + sessSel.selectedOptions[0].text) }, 'Load session (first 30 min of speech)')),
      info,
      h('h3', {}, 'Modes'), ...modes.map((m) => h('label', {}, h('input', { type: 'checkbox', checked: m.on, onchange: (e) => (m.on = e.target.checked) }), m.label)),
      h('h3', {}, 'Reference transcripts (optional, enables WER/CER)'), refs.native, refs.roman, refs.english,
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: run }, 'Run bake-off'), h('button', { class: 'btn sec', onclick: () => quotaProbe(40) }, 'Rate-limit probe (burns quota)'))),
    h('div', { class: 'card' }, h('h3', {}, 'Log'), logBox), results);
}
