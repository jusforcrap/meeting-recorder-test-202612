export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v; else if (k === 'html') el.innerHTML = v;
    else if (k in el && typeof v !== 'string') el[k] = v; else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
export const $ = (s, r = document) => r.querySelector(s);
export function fmtDur(ms) { if (ms == null || !isFinite(ms)) return '–'; const s = Math.round(ms / 1000); return `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m ${String(s % 60).padStart(2, '0')}s`; }
export function fmtBytes(b) { if (b == null) return '–'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < 4) { b /= 1024; i++; } return `${b.toFixed(i ? 1 : 0)} ${u[i]}`; }
export const pct = (x, d = 1) => (x == null || !isFinite(x) ? '–' : `${(x * 100).toFixed(d)}%`);
export function download(name, data, type = 'application/octet-stream') {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  const a = h('a', { href: url, download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000);
}
export function verdict(ok, warn = false) { return h('span', { class: ok ? 'pass' : warn ? 'warn' : 'fail' }, ok ? 'PASS' : warn ? 'CHECK' : 'FAIL'); }
export function statBox(label, value) { return h('div', { class: 'stat' }, h('b', {}, value), h('span', {}, label)); }

/** Where public assets (worklet, models, ort) live, relative to the page: <meta name=asset-base>. */
export const ASSET_BASE = new URL(document.querySelector('meta[name=asset-base]')?.content || './', location.href).href;
