// Every test result is saved automatically on the phone; this tab lists and exports them (survives refreshes/crashes).
import { h, download } from '../ui.js';
import { all, del } from '../lib/db.js';

export async function render() {
  const list = (await all('results')).filter((r) => r.data).sort((a, b) => (b.t || 0) - (a.t || 0));
  return h('div', {}, h('div', { class: 'card' }, h('h2', {}, 'Saved results'),
    h('p', { class: 'mut' }, 'T0, T2 and T3 results are saved here automatically as they are produced, so a page refresh does not lose them. T1 reports are under the T1 tab. Tap Export to save a JSON file to Downloads, then share it back.'),
    list.length ? h('table', {}, h('tbody', {}, list.map((r) => h('tr', {},
      h('td', {}, h('b', {}, r.kind), h('div', { class: 'mut' }, new Date(r.t).toLocaleString())),
      h('td', {}, r.title || ''),
      h('td', {}, h('button', { class: 'btn sec', onclick: () => download(`${r.id}.json`, JSON.stringify(r.data, null, 1), 'application/json') }, 'Export'), ' ',
        h('button', { class: 'btn sec', onclick: async (e) => { if (confirm('Delete this result?')) { await del('results', r.id); e.target.closest('tr').remove(); } } }, '✕')))))) : h('p', { class: 'mut' }, 'Nothing saved yet.')));
}
