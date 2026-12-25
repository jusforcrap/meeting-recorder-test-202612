import { h } from '../../src/ui.js';
import { getSettings, saveSettings, OUTPUT_FORMATS, DEFAULTS } from '../lib/settings.js';
import { LANGUAGES } from '../lib/language.js';
import { all, del } from '../lib/db.js';
import { configurePipeline } from '../main.js';

export async function render() {
  const s = await getSettings();
  const save = async (patch) => { await saveSettings(patch); configurePipeline(); };
  const num = (k, label, hint, step = 'any') => h('label', { class: 'col' }, h('span', {}, label), h('input', { type: 'number', step, value: s[k], onchange: (e) => save({ [k]: +e.target.value }) }), hint ? h('span', { class: 'mut' }, hint) : '');
  const profiles = await all('profiles');
  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'Transcription (Groq, free)'),
      h('p', { class: 'mut' }, 'Get a free key at console.groq.com → API Keys. It is stored only on this phone. Meeting audio is sent to Groq for transcription; everything else stays on the phone.'),
      h('label', { class: 'col' }, h('span', {}, 'Groq API key'), h('input', { type: 'password', value: s.groqKey, placeholder: 'gsk_…', onchange: (e) => save({ groqKey: e.target.value.trim() }) })),
      h('label', { class: 'col' }, h('span', {}, 'Default spoken language'), h('select', { onchange: (e) => save({ language: e.target.value }) }, LANGUAGES.map(([k, v]) => h('option', { value: k, selected: k === s.language }, v)))),
      h('label', { class: 'col' }, h('span', {}, 'Default transcript style'), h('select', { onchange: (e) => save({ outputFormat: e.target.value }) }, Object.entries(OUTPUT_FORMATS).map(([k, v]) => h('option', { value: k, selected: k === s.outputFormat }, v.label))))),
    h('div', { class: 'card' }, h('h2', {}, 'Recording'),
      num('pauseSplitMs', 'Pause that splits snippets (ms)', 'Snippets end at a pause this long once they are 10 s+ long.'),
      num('maxSnippetMs', 'Maximum snippet length (ms)', 'Long monologues are cut at this length.'),
      num('posThreshold', 'Speech sensitivity (0–1, lower = more sensitive)', 'Lower it if quiet speakers are missed; raise it if background noise is recorded.'),
      num('discardSilenceMs', 'Silence dropped after (ms)'),
      h('label', {}, h('input', { type: 'checkbox', checked: s.keepScreenOn, onchange: (e) => save({ keepScreenOn: e.target.checked }) }), 'Keep screen on while recording (uses more battery)'),
      h('label', {}, h('input', { type: 'checkbox', checked: s.keepFullRecording, onchange: (e) => save({ keepFullRecording: e.target.checked }) }), 'Also keep the full recording, silences included (≈ 14 MB per hour), for "Download full recording"')),
    h('div', { class: 'card' }, h('h2', {}, 'Speakers'),
      num('speakerThreshold', 'Voice similarity threshold (0–1)', 'Lower = fewer speakers (similar voices merge); higher = more speakers.'),
      num('minSpeakerSec', 'Ignore "speakers" with less than (s) of speech', 'Short fragments are folded into the nearest real speaker.'),
      h('h3', {}, 'Saved voice samples'), profiles.length ? profiles.map((p) => h('div', { class: 'row' }, h('span', { style: 'flex:1' }, p.name), h('button', { class: 'btn sec', onclick: async (e) => { await del('profiles', p.id); e.target.closest('.row').remove(); } }, 'Delete'))) : h('p', { class: 'mut' }, 'None yet. Add them when setting up a meeting.')),
    h('div', { class: 'card' }, h('button', { class: 'btn sec', onclick: async () => { await save({ ...DEFAULTS, groqKey: s.groqKey }); location.reload(); } }, 'Reset to defaults (keeps API key)')));
}
