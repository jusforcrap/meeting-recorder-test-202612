import { h, fmtDur, fmtBytes } from '../../src/ui.js';
import { all, bySession } from '../lib/db.js';
import { getSettings } from '../lib/settings.js';
import { R } from '../recording.js';

export const STATUS = { new: ['Not started', ''], recording: ['Recording', 'rec'], interrupted: ['Interrupted', 'warn'], processing: ['Processing', 'warn'], importing: ['Importing', 'warn'], ready: ['Ready', 'ok'] };
export async function render() {
  const s = await getSettings();
  const sessions = (await all('sessions')).sort((a, b) => b.startedAt - a.startedAt);
  let est = {}; try { est = await navigator.storage.estimate(); } catch {}
  const free = est.quota != null ? est.quota - est.usage : null;
  const rows = [];
  for (const m of sessions) {
    const sn = (await bySession('snippets', m.id)).filter((x) => x.status === 'saved');
    const done = sn.filter((x) => x.asr === 'done' && x.diar === 'done').length;
    const [label, cls] = STATUS[m.status] || [m.status, ''];
    rows.push(h('a', { class: 'card sess', href: `#/m/${m.id}` },
      h('div', { class: 'row', style: 'justify-content:space-between' }, h('b', {}, m.title), h('span', { class: 'chip ' + cls }, m.id === R?.id ? '● Recording' : label + (m.status === 'processing' || m.status === 'interrupted' ? ` ${done}/${sn.length}` : ''))),
      h('div', { class: 'mut' }, `${new Date(m.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · ${fmtDur(m.recordedMs || 0)} recorded · ${fmtDur(m.speechMs || 0)} speech`),
      m.participants?.length ? h('div', { class: 'mut' }, m.participants.map((p) => p.name).join(', ')) : ''));
  }
  return h('div', {},
    !s.groqKey ? h('div', { class: 'card' }, h('b', {}, 'One-time setup: '), 'add your free Groq API key in ', h('a', { href: '#/settings' }, 'Settings'), ' so meetings can be transcribed. Recording works without it; transcription starts once the key is added.') : '',
    R ? h('a', { class: 'card sess', href: `#/m/${R.id}` }, h('span', { class: 'recdot' }), h('b', {}, 'Recording in progress – tap to open')) :
      h('a', { href: '#/new' }, h('button', { class: 'btn big full' }, '+ New meeting')),
    h('p', { class: 'mut', style: 'text-align:center' }, free != null ? `${fmtBytes(free)} free for recordings (≈ ${Math.floor(free / (32000 * 3600))} h of speech)` : ''),
    rows.length ? rows : h('p', { class: 'mut', style: 'text-align:center' }, 'No meetings yet.'),
    h('p', { class: 'mut', style: 'text-align:center' }, h('a', { href: './testkit/' }, 'Phase 0 test kit')));
}
