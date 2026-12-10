import { h, $ } from './ui.js';
import { getSettings, saveSettings } from './settings.js';
import { checkCrashedSessions } from './tabs/record.js';

const TABS = [
  ['device', 'T0 Device', () => import('./tabs/device.js')],
  ['record', 'T1 6-hour soak', () => import('./tabs/record.js')],
  ['transcribe', 'T2 Hinglish ASR', () => import('./tabs/transcribe.js')],
  ['diarize', 'T3 Speakers', () => import('./tabs/diarize.js')],
  ['cloud', 'T4 Cloud fallback', () => import('./tabs/cloud.js')],
  ['results', 'Results', () => import('./tabs/results.js')],
  ['settings', 'Settings', null],
];

async function show(id) {
  location.hash = id;
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('on', b.dataset.id === id));
  const view = $('#view'); view.replaceChildren(h('p', { class: 'mut' }, 'Loading…'));
  const t = TABS.find((x) => x[0] === id) || TABS[0];
  try {
    const node = t[2] ? await (await t[2]()).render() : await renderSettings();
    view.replaceChildren(node);
  } catch (e) { view.replaceChildren(h('pre', {}, String(e?.stack || e))); }
}

async function renderSettings() {
  const s = await getSettings();
  const f = (k, label, type = 'text', hint = '') => h('label', { class: 'col' }, h('span', {}, label), h('input', { type, value: s[k] ?? '', oninput: (e) => saveSettings({ [k]: e.target.value }) }), hint && h('span', { class: 'mut' }, hint));
  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'Groq (free tier)'),
      h('p', { class: 'mut' }, 'Create a free key at console.groq.com → API Keys. The key stays in this browser only (IndexedDB). Audio sent to Groq leaves the phone; that is part of what is being tested.'),
      f('groqKey', 'Groq API key', 'password'),
      f('asrModel', 'Whisper model for live upload (T1)'), f('asrLanguage', 'Language hint (hi, en or empty = auto)'),
      f('asrPrompt', 'Prompt (biases script/vocabulary)'), f('llmModel', 'LLM for romanisation (T2)')),
    h('div', { class: 'card' }, h('h2', {}, 'Speaker models (Hugging Face, downloaded on first use)'),
      f('segModel', 'Segmentation model'), f('embModel', 'Speaker-embedding model')),
    h('div', { class: 'card' }, h('h2', {}, 'Cloud fallback'), f('cloudUrl', 'Modal endpoint URL (from cloud/modal_whisperx.py)', 'url')),
  );
}

document.querySelector('#tabs').append(...TABS.map(([id, label]) => h('button', { 'data-id': id, onclick: () => show(id) }, label)));
show((location.hash || '#device').slice(1));
getSettings();
checkCrashedSessions().then((msg) => msg && $('#banner').append(h('main', {}, h('div', { class: 'card' }, msg))));

if ('serviceWorker' in navigator) {
  if (new URLSearchParams(location.search).has('noisolation')) navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister()));
  else navigator.serviceWorker.register('../sw.js', { scope: '../' }).then(() => {
    // first load: reload once so the page is served (and cross-origin isolated) by the service worker
    if (!navigator.serviceWorker.controller && !sessionStorage.getItem('sw-reloaded')) { sessionStorage.setItem('sw-reloaded', '1'); navigator.serviceWorker.ready.then(() => location.reload()); }
  }).catch(() => {});
}
