// Split long audio into chunks <= maxSec, cutting at the quietest 32 ms frame in [minSec, maxSec].
export function chunkAudio(samples, sr = 16000, minSec = 25, maxSec = 45) {
  const frame = Math.round(sr * 0.032), chunks = [];
  let start = 0;
  while (start < samples.length) {
    if (samples.length - start <= maxSec * sr) { chunks.push([start, samples.length]); break; }
    let best = start + maxSec * sr, bestE = Infinity;
    for (let p = start + minSec * sr; p + frame <= start + maxSec * sr; p += frame) {
      let e = 0; for (let i = p; i < p + frame; i++) e += samples[i] * samples[i];
      if (e < bestE) { bestE = e; best = p + (frame >> 1); }
    }
    chunks.push([start, best]); start = best;
  }
  return chunks.map(([s, e]) => ({ start: s / sr, end: e / sr, samples: samples.subarray(s, e) }));
}
