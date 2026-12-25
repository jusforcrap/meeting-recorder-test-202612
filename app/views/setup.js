// New meeting: title, participants (optional reusable voice samples), output format, storage check → Start.
import { h, fmtBytes } from '../../src/ui.js';
import { all, put, del } from '../lib/db.js';
import { getSettings, OUTPUT_FORMATS } from '../lib/settings.js';
import { createSession, startRecording, importRecording } from '../recording.js';
import { LANGUAGES } from '../lib/language.js';
import { embedVoice } from '../main.js';
import { decodeFileTo16k } from '../../src/lib/session-audio.js';

export async function render() {
  const s = await getSettings();
  const profiles = (await all('profiles')).sort((a, b) => a.name.localeCompare(b.name));
  const parts = []; // {name, profileId?}
  let fmt = s.outputFormat, lang = s.language || 'auto';
  const title = h('input', { type: 'text', placeholder: 'Meeting title (optional)', class: 'full' });
  const list = h('div'); const msg = h('p', { class: 'mut' });
  let est = {}; try { est = await navigator.storage.estimate(); } catch {}
  const free = est.quota - est.usage;

  async function recordSample(name) {
    msg.textContent = `Recording ${name}'s voice for 8 seconds… ask them to speak normally.`;
    const st = await navigator.mediaDevices.getUserMedia({ audio: true });
    const rec = new MediaRecorder(st), chunks = []; rec.ondataavailable = (e) => chunks.push(e.data); rec.start();
    await new Promise((r) => setTimeout(r, 8000)); rec.stop(); await new Promise((r) => (rec.onstop = r)); st.getTracks().forEach((t) => t.stop());
    msg.textContent = 'Analysing voice (first time downloads the speaker model, ~30 MB)…';
    const emb = await embedVoice(await decodeFileTo16k(new Blob(chunks)));
    const prof = { id: 'p' + Date.now().toString(36), name, emb, createdAt: Date.now() }; await put('profiles', prof); profiles.push(prof);
    msg.textContent = `Voice sample saved for ${name}. It will be reused in future meetings.`;
    return prof.id;
  }
  function draw() {
    list.replaceChildren(...parts.map((p, i) => h('div', { class: 'spk' },
      h('input', { type: 'text', value: p.name, placeholder: 'Name', oninput: (e) => (p.name = e.target.value), style: 'flex:1' }),
      p.profileId ? h('span', { class: 'chip ok' }, '✓ voice') : h('button', { class: 'btn sec', onclick: async () => { if (!p.name.trim()) return (msg.textContent = 'Type the name first.'); try { p.profileId = await recordSample(p.name.trim()); } catch (e) { msg.textContent = String(e.message || e); } draw(); } }, '🎤 Voice sample'),
      h('button', { class: 'btn sec', onclick: () => { parts.splice(i, 1); draw(); } }, '✕'))),
      h('div', { class: 'row' },
        h('button', { class: 'btn sec', onclick: () => { parts.push({ name: '' }); draw(); list.querySelector('input:last-of-type')?.focus(); } }, '+ Add participant'),
        profiles.filter((p) => !parts.find((x) => x.profileId === p.id)).length ? h('select', { onchange: (e) => { const p = profiles.find((x) => x.id === e.target.value); if (p) parts.push({ name: p.name, profileId: p.id }); draw(); } },
          h('option', { value: '' }, '+ Saved voices…'), profiles.filter((p) => !parts.find((x) => x.profileId === p.id)).map((p) => h('option', { value: p.id }, p.name))) : ''));
  }
  draw();
  const start = h('button', { class: 'btn big full', onclick: async () => {
    start.disabled = true; msg.textContent = 'Starting…';
    try {
      const id = await createSession({ title: title.value.trim(), participants: parts.filter((p) => p.name.trim()).map((p) => ({ name: p.name.trim(), profileId: p.profileId || null })), outputFormat: fmt, language: lang });
      await startRecording(id); location.hash = `#/m/${id}`;
    } catch (e) { msg.textContent = 'Could not start: ' + (e.message || e) + '. Allow microphone access and try again.'; start.disabled = false; }
  } }, '● Start recording');
  const fileIn = h('input', { type: 'file', accept: 'audio/*,video/*,.mp3,.m4a,.aac,.amr,.ogg,.opus,.wav,.3gp', style: 'display:none', onchange: async () => {
    const file = fileIn.files[0]; if (!file) return;
    start.disabled = imp.disabled = true;
    if (file.size > 150e6) imsg.textContent = 'Large file: this may take a while or run out of memory on the phone.';
    try {
      const id = await importRecording({ file, title: title.value.trim(), participants: parts.filter((p) => p.name.trim()).map((p) => ({ name: p.name.trim(), profileId: p.profileId || null })), outputFormat: fmt, language: lang, onProgress: (t) => (imsg.textContent = t) });
      location.hash = `#/m/${id}`;
    } catch (e) { imsg.textContent = 'Could not import: ' + (e.message || e); start.disabled = imp.disabled = false; }
  } });
  const imsg = h('p', { class: 'mut' });
  const imp = h('button', { class: 'btn sec full', style: 'margin-top:8px', onclick: () => fileIn.click() }, '⬆ Import a recording (call recording, voice note…)');
  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'New meeting'), title),
    h('div', { class: 'card' }, h('h2', {}, 'Participants'), h('p', { class: 'mut' }, 'Optional. The number of participants helps the app count speakers correctly. A voice sample lets it put the right name on someone from their first words; without one, you name speakers yourself during or after the meeting.'), list, msg),
    h('div', { class: 'card' }, h('h2', {}, 'Language spoken'), h('select', { class: 'full', onchange: (e) => (lang = e.target.value) }, LANGUAGES.map(([k, v]) => h('option', { value: k, selected: k === lang }, v))),
      h('p', { class: 'mut' }, 'Auto-detect works for any language; picking it is a little more accurate from the first words. English mixed in is fine either way.')),
    h('div', { class: 'card' }, h('h2', {}, 'Transcript style'), ...Object.entries(OUTPUT_FORMATS).map(([k, v]) => h('label', { style: 'margin:6px 0' }, h('input', { type: 'radio', name: 'fmt', checked: k === fmt, onchange: () => (fmt = k) }), v.label))),
    h('div', { class: 'card' }, h('p', { class: 'mut' }, `Free storage: ${fmtBytes(free)} (≈ ${Math.floor(free / (32000 * 3600))} h of speech). `, free < s.lowStorageMB * 1e6 ? h('b', { class: 'fail' }, 'Storage is low – free up space before a long meeting.') : ''),
      h('p', { class: 'mut' }, 'Tip: put the phone in the middle of the table. You can lock the screen; recording continues. Keep the app open (don\'t swipe it away).'), start, imp, fileIn, imsg));
}
