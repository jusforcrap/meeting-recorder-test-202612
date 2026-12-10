// pyannote/segmentation-3.0 powerset decoding: 7 classes for 3 local speakers, max 2 simultaneous.
export const POWERSET = [[], [0], [1], [2], [0, 1], [0, 2], [1, 2]];
/** logits: Float32Array length frames*7 (row-major). Returns per-frame arrays of active local speakers. */
export function decodePowerset(logits, numFrames, numClasses = 7) {
  const out = new Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    let best = 0, bv = -Infinity;
    for (let c = 0; c < numClasses; c++) { const v = logits[f * numClasses + c]; if (v > bv) { bv = v; best = c; } }
    out[f] = POWERSET[best] || [];
  }
  return out;
}
/** Turn per-frame activity into per-local-speaker turns. frameSec = seconds per output frame. */
export function framesToTurns(active, frameSec, offsetSec = 0, minDur = 0.2) {
  const turns = [];
  for (const spk of [0, 1, 2]) {
    let s = -1;
    for (let f = 0; f <= active.length; f++) {
      const on = f < active.length && active[f].includes(spk);
      if (on && s < 0) s = f;
      if (!on && s >= 0) { const d = (f - s) * frameSec; if (d >= minDur) turns.push({ local: spk, start: offsetSec + s * frameSec, end: offsetSec + f * frameSec }); s = -1; }
    }
  }
  return turns.sort((a, b) => a.start - b.start);
}
/** Frames where exactly this speaker is active alone (clean audio for embedding). */
export function soloMask(active, spk) { return active.map((a) => a.length === 1 && a[0] === spk); }
