// T0: does this browser/phone have every API the app depends on?
import { h, fmtBytes, verdict } from '../ui.js';
import { put } from '../lib/db.js';

async function opfsSyncInWorker() {
  const src = `onmessage = async () => { try { const r = await navigator.storage.getDirectory(); const f = await r.getFileHandle('p0-probe.bin', {create:true}); const h = await f.createSyncAccessHandle(); h.write(new Uint8Array([1,2,3]), {at:0}); h.flush(); const n = h.getSize(); h.close(); await r.removeEntry('p0-probe.bin'); postMessage(n === 3); } catch (e) { postMessage(String(e)); } }`;
  const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  return new Promise((res) => { w.onmessage = (e) => { res(e.data); w.terminate(); }; w.postMessage(0); setTimeout(() => res('timeout'), 5000); });
}
async function wasmFeatures() {
  const simd = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  return { simd, threads: typeof SharedArrayBuffer !== 'undefined' && crossOriginIsolated };
}

export async function render() {
  const out = h('tbody');
  const card = h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'T0 · Device & browser capability check'),
      h('p', { class: 'mut' }, 'Run this first on each test phone. Every "required" row must pass. Tap "Test microphone" to check the 16 kHz capture path too.'),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: run }, 'Run checks'), h('button', { class: 'btn sec', onclick: () => mic(out) }, 'Test microphone (3 s)')),
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Check'), h('th', {}, 'Result'), h('th', {}, ''))), out)));
  const rows = [];
  const add = (name, value, ok, required = true) => { rows.push({ name, value, ok, required }); out.append(h('tr', {}, h('td', {}, name, required ? '' : h('span', { class: 'mut' }, ' (optional)')), h('td', {}, String(value)), h('td', {}, verdict(ok, !required)))); };
  async function run() {
    out.replaceChildren(); rows.length = 0;
    add('User agent', navigator.userAgent, true, false);
    add('Secure context (HTTPS)', isSecureContext, isSecureContext);
    add('getUserMedia', !!navigator.mediaDevices?.getUserMedia, !!navigator.mediaDevices?.getUserMedia);
    add('AudioWorklet', typeof AudioWorkletNode !== 'undefined', typeof AudioWorkletNode !== 'undefined');
    let ctx16 = false; try { const c = new AudioContext({ sampleRate: 16000 }); ctx16 = c.sampleRate === 16000; c.close(); } catch {}
    add('AudioContext at 16 kHz', ctx16, ctx16, false);
    add('Web Workers + module workers', typeof Worker !== 'undefined', typeof Worker !== 'undefined');
    add('IndexedDB', !!self.indexedDB, !!self.indexedDB);
    const sync = await opfsSyncInWorker(); add('OPFS sync access (crash-safe writes)', sync, sync === true);
    let persisted = false; try { persisted = await navigator.storage.persist(); } catch {}
    add('Persistent storage granted', persisted, persisted, false);
    let est = {}; try { est = await navigator.storage.estimate(); } catch {}
    add('Storage quota / used', `${fmtBytes(est.quota)} / ${fmtBytes(est.usage)}`, (est.quota || 0) > 500e6);
    add('Wake Lock API', 'wakeLock' in navigator, 'wakeLock' in navigator, false);
    let bat = null; try { bat = await navigator.getBattery(); } catch {}
    add('Battery API', bat ? `${Math.round(bat.level * 100)}% ${bat.charging ? '(charging)' : ''}` : 'unavailable', !!bat, false);
    add('Media Session API', 'mediaSession' in navigator, 'mediaSession' in navigator, false);
    add('Page Lifecycle (freeze/resume events)', 'onfreeze' in document, 'onfreeze' in document, false);
    const wf = await wasmFeatures();
    add('WASM SIMD', wf.simd, wf.simd);
    add('WASM threads (cross-origin isolated)', wf.threads, wf.threads, false);
    add('CPU cores / device memory', `${navigator.hardwareConcurrency} / ${navigator.deviceMemory ?? '?'} GB`, true, false);
    add('Installed as app (standalone)', matchMedia('(display-mode: standalone)').matches, matchMedia('(display-mode: standalone)').matches, false);
    add('Network', navigator.onLine ? (navigator.connection?.effectiveType || 'online') : 'offline', navigator.onLine, false);
    await put('results', { id: 'device-' + Date.now(), kind: 'T0 device', t: Date.now(), title: `${rows.filter((r) => r.required && !r.ok).length} required check(s) failing`, data: { ua: navigator.userAgent, rows } });
  }
  async function mic(tbody) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
      const ctx = new AudioContext({ sampleRate: 16000 }); const an = ctx.createAnalyser(); ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Float32Array(2048); let peak = 0; const t0 = Date.now();
      while (Date.now() - t0 < 3000) { an.getFloatTimeDomainData(buf); for (const x of buf) peak = Math.max(peak, Math.abs(x)); await new Promise((r) => setTimeout(r, 50)); }
      const st = stream.getAudioTracks()[0].getSettings();
      stream.getTracks().forEach((t) => t.stop()); ctx.close();
      tbody.append(h('tr', {}, h('td', {}, 'Microphone capture'), h('td', {}, `context ${ctx.sampleRate} Hz, track ${st.sampleRate ?? '?'} Hz, peak ${peak.toFixed(3)}`), h('td', {}, verdict(peak > 0.01))));
    } catch (e) { tbody.append(h('tr', {}, h('td', {}, 'Microphone capture'), h('td', {}, String(e)), h('td', {}, verdict(false)))); }
  }
  run();
  return card;
}
