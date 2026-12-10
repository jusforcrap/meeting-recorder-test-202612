import { h, $ } from '../src/ui.js';
import { ASSET_BASE } from '../src/ui.js';
import { getSettings, saveSettings } from './lib/settings.js';
import { recoverCrashed, R } from './recording.js';

export const pipeline = new Worker(new URL('./workers/pipeline.worker.js', import.meta.url), { type: 'module' });
export let pipelineStatus = {};
const embedWaiters = new Map();
export function embedVoice(samples) { const reqId = Math.random().toString(36).slice(2); return new Promise((res, rej) => { embedWaiters.set(reqId, (d) => (d.error ? rej(new Error(d.error)) : res(d.emb))); pipeline.postMessage({ type: 'embed', reqId, samples }); }); }
pipeline.onmessage = (e) => { if (e.data.type === 'embedded') { embedWaiters.get(e.data.reqId)?.(e.data); embedWaiters.delete(e.data.reqId); } if (e.data.type === 'status') pipelineStatus = e.data.status; if (e.data.type === 'session') window.dispatchEvent(new CustomEvent('mr-session', { detail: e.data.sessionId })); };
export async function configurePipeline() { pipeline.postMessage({ type: 'config', cfg: { base: ASSET_BASE, settings: { ...(await getSettings()) } } }); }

const routes = [
  [/^#?\/?$/, () => import('./views/home.js')],
  [/^#\/new$/, () => import('./views/setup.js')],
  [/^#\/m\/([\w]+)$/, () => import('./views/meeting.js')],
  [/^#\/settings$/, () => import('./views/settings.js')],
];
let cleanup = null;
async function route() {
  const hash = location.hash || '#/';
  for (const [re, load] of routes) {
    const m = hash.match(re); if (!m) continue;
    cleanup?.(); cleanup = null;
    const view = $('#view');
    try { const mod = await load(); const out = await mod.render(...m.slice(1)); view.replaceChildren(out.el || out); cleanup = out.cleanup || null; window.scrollTo(0, 0); }
    catch (e) { view.replaceChildren(h('pre', {}, String(e?.stack || e))); }
    return;
  }
  location.hash = '#/';
}
window.addEventListener('hashchange', route);
async function banner() { // interrupted meetings stay flagged until resumed or finished
  const { all } = await import('./lib/db.js');
  const x = (await all('sessions')).find((s) => s.status === 'interrupted');
  const onIt = location.hash === `#/m/${x?.id}`;
  $('#banner').replaceChildren(...(x && !onIt ? [h('main', {}, h('div', { class: 'card' }, h('b', {}, 'Recording was interrupted. '), `"${x.title}" stopped unexpectedly (app closed or phone restarted). Everything up to that moment is saved. `, h('a', { href: `#/m/${x.id}` }, 'Open it to resume or finish.')))] : []));
}
window.addEventListener('hashchange', banner); setInterval(banner, 3000);

(async () => {
  const p = new URLSearchParams(location.search);
  if (p.has('mockdiar')) await saveSettings({ mockDiarization: p.get('mockdiar') !== '0' }); // automated tests only
  await configurePipeline();
  await recoverCrashed();
  route(); banner();
})();
window.addEventListener('beforeunload', (e) => { if (R) { e.preventDefault(); e.returnValue = ''; } });

if ('serviceWorker' in navigator && !new URLSearchParams(location.search).has('noisolation')) navigator.serviceWorker.register('./sw.js').then(() => {
  if (!navigator.serviceWorker.controller && !sessionStorage.getItem('sw-reloaded')) { sessionStorage.setItem('sw-reloaded', '1'); navigator.serviceWorker.ready.then(() => location.reload()); }
}).catch(() => {});
