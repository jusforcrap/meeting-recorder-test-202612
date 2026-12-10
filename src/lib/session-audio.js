// Read a recorded session's snippets back as one contiguous speech buffer (for T2/T3).
import { bySession } from './db.js';
import { decodeWav } from './wav.js';
export async function loadSessionAudio(sessionId, maxMinutes = 30) {
  const root = await navigator.storage.getDirectory();
  const dir = await (await root.getDirectoryHandle('sessions')).getDirectoryHandle(sessionId);
  const snippets = (await bySession('snippets', sessionId)).filter((s) => s.status === 'saved').sort((a, b) => a.index - b.index);
  const parts = [], map = []; let total = 0;
  for (const s of snippets) {
    const { samples } = decodeWav(new Uint8Array(await (await (await dir.getFileHandle(s.file)).getFile()).arrayBuffer()));
    if (total + samples.length > maxMinutes * 60 * 16000) break;
    map.push({ offset: total / 16000, duration: samples.length / 16000, snippet: s.index, wallStart: s.wallStart });
    parts.push(samples); total += samples.length;
  }
  const out = new Float32Array(total); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return { samples: out, map };
}
/** Decode any audio file the browser understands to 16 kHz mono. */
export async function decodeFileTo16k(file) {
  const buf = await file.arrayBuffer();
  const tmp = new AudioContext(); const decoded = await tmp.decodeAudioData(buf); tmp.close();
  const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000);
  const src = off.createBufferSource(); src.buffer = decoded; src.connect(off.destination); src.start();
  return (await off.startRendering()).getChannelData(0);
}
