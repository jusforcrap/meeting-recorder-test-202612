// T4: cloud fallback – time a whisperX (transcription + speakers) job on Modal for the same audio.
import { h, download, fmtDur, verdict } from '../ui.js';
import { all } from '../lib/db.js';
import { getSettings } from '../settings.js';
import { encodeWav } from '../lib/wav.js';
import { loadSessionAudio, decodeFileTo16k } from '../lib/session-audio.js';
import { der, parseTurns } from '../lib/metrics.js';

export async function render() {
  const settings = await getSettings();
  let audio = null, name = '';
  const info = h('span', { class: 'mut' }, 'No audio loaded'); const out = h('div'); const logBox = h('pre');
  const log = (m) => { logBox.textContent += m + '\n'; };
  const ref = h('textarea', { placeholder: 'Optional reference turns for DER (same format as T3)' });
  const sessSel = h('select', {}, h('option', { value: '' }, '— or use a T1 session —'));
  (await all('sessions')).filter((s) => s.kind === 'record').forEach((s) => sessSel.append(h('option', { value: s.id }, s.name)));
  const set = (s, n) => { audio = s; name = n; info.textContent = `${n}: ${(s.length / 16000 / 60).toFixed(1)} min`; };
  async function run() {
    if (!settings.cloudUrl) return log('Deploy cloud/modal_whisperx.py and paste its URL in Settings.');
    if (!audio) return log('Load audio first.');
    const body = new FormData(); body.append('file', new Blob([encodeWav(audio)], { type: 'audio/wav' }), 'audio.wav'); body.append('language', 'hi');
    log(`Uploading ${(audio.length / 16000 / 60).toFixed(1)} min… (the first call also includes a GPU cold start of ~1–3 min)`);
    const t0 = performance.now();
    try {
      const res = await fetch(settings.cloudUrl, { method: 'POST', body });
      const j = await res.json(); const ms = performance.now() - t0;
      if (!res.ok) throw new Error(JSON.stringify(j));
      const turns = j.segments.map((s) => ({ start: s.start, end: s.end, speaker: s.speaker || 'S?' }));
      const refT = parseTurns(ref.value), d = refT.length ? der(refT, turns) : null;
      const rtf = ms / 1000 / (audio.length / 16000);
      out.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'Cloud result'),
        h('table', {}, h('tbody', {},
          h('tr', {}, h('td', {}, 'Round trip'), h('td', {}, `${fmtDur(ms)} (RTF ${rtf.toFixed(3)}, server ${j.timing ? JSON.stringify(j.timing) : ''})`), h('td', {}, verdict(rtf * 6 < 1, rtf * 6 < 2))),
          h('tr', {}, h('td', {}, '6 h meeting projected (worst case 4 h speech)'), h('td', {}, fmtDur(rtf * 4 * 3600e3)), h('td', {}, verdict(rtf * 4 * 3600e3 < 3600e3))),
          h('tr', {}, h('td', {}, 'DER'), h('td', {}, d ? (d.der * 100).toFixed(1) + '%' : 'add reference'), h('td', {}, verdict(d && d.der <= 0.2, !d))))),
        h('pre', {}, j.segments.map((s) => `[${s.start.toFixed(1)}] ${s.speaker}: ${s.text}`).join('\n')),
        h('button', { class: 'btn sec', onclick: () => download('t4-cloud.json', JSON.stringify({ audio: name, ms, rtf, der: d, result: j }, null, 1)) }, 'Export JSON')));
    } catch (e) { log('ERROR ' + e); }
  }
  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'T4 · Cloud fallback (only if T3 fails on the phone)'),
      h('p', { class: 'mut' }, 'Deploy cloud/modal_whisperx.py (see README; uses Modal\'s free monthly credits and a free Hugging Face token). Then compare its accuracy and turnaround with T2 + T3 on the same audio.'),
      h('div', { class: 'row' }, h('input', { type: 'file', accept: 'audio/*,video/*', onchange: async (e) => set(await decodeFileTo16k(e.target.files[0]), e.target.files[0].name) }), sessSel, h('button', { class: 'btn sec', onclick: async () => sessSel.value && set((await loadSessionAudio(sessSel.value, 60)).samples, 'session') }, 'Load session')),
      info, ref, h('div', { class: 'row' }, h('button', { class: 'btn', onclick: run }, 'Run on cloud'))),
    h('div', { class: 'card' }, logBox), out);
}
