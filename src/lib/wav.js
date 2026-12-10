// 16-bit PCM mono WAV helpers.
export function wavHeader(sampleRate, numSamples) {
  const b = new ArrayBuffer(44), v = new DataView(b);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + numSamples * 2, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, numSamples * 2, true);
  return new Uint8Array(b);
}
export function floatToInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) { const s = Math.max(-1, Math.min(1, f32[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
  return out;
}
export function int16ToFloat(i16) {
  const out = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) out[i] = i16[i] / 0x8000;
  return out;
}
export function encodeWav(f32, sampleRate = 16000) {
  const pcm = floatToInt16(f32), h = wavHeader(sampleRate, pcm.length);
  const out = new Uint8Array(44 + pcm.byteLength);
  out.set(h, 0); out.set(new Uint8Array(pcm.buffer), 44);
  return out;
}
/** Parse 16-bit PCM mono WAV (our own files). Returns {sampleRate, samples: Float32Array}. */
export function decodeWav(u8) {
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let off = 12, sampleRate = 16000, data = null;
  while (off + 8 <= u8.length) {
    const id = String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
    let size = v.getUint32(off + 4, true);
    if (id === 'fmt ') sampleRate = v.getUint32(off + 12, true);
    if (id === 'data') { if (off + 8 + size > u8.length) size = u8.length - off - 8; data = [off + 8, size]; break; }
    off += 8 + size + (size & 1);
  }
  if (!data) throw new Error('No data chunk');
  const n = Math.floor(data[1] / 2), i16 = new Int16Array(n);
  for (let i = 0; i < n; i++) i16[i] = v.getInt16(data[0] + i * 2, true);
  return { sampleRate, samples: int16ToFloat(i16) };
}
