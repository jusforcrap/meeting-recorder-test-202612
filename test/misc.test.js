import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav, decodeWav } from '../src/lib/wav.js';
import { chunkAudio } from '../src/lib/chunker.js';
import { decodePowerset, framesToTurns } from '../src/lib/powerset.js';
import { assignWords, wordsToBlocks, exportTxt } from '../src/lib/assemble.js';

test('wav round trip', () => {
  const s = Float32Array.from({ length: 1600 }, (_, i) => Math.sin(i / 10) * 0.5);
  const d = decodeWav(encodeWav(s));
  assert.equal(d.sampleRate, 16000); assert.equal(d.samples.length, 1600);
  assert.ok(Math.abs(d.samples[100] - s[100]) < 1e-3);
});
test('chunker: chunks <= 45 s, contiguous, cut at quiet point', () => {
  const sr = 16000, s = new Float32Array(sr * 100).map(() => 0.5);
  s.fill(0, sr * 38, sr * 38 + 800);
  const c = chunkAudio(s, sr);
  assert.ok(c.every((x) => x.end - x.start <= 45.001));
  assert.ok(Math.abs(c[0].end - 38.016) < 0.05);
  assert.equal(c[c.length - 1].end, 100);
});
test('powerset decode + turns', () => {
  const frames = 10, L = new Float32Array(frames * 7).fill(-5);
  for (let f = 0; f < 5; f++) L[f * 7 + 1] = 5;        // spk0
  for (let f = 5; f < 7; f++) L[f * 7 + 4] = 5;        // spk0+spk1
  for (let f = 7; f < 10; f++) L[f * 7 + 2] = 5;       // spk1
  const t = framesToTurns(decodePowerset(L, frames), 0.1, 100, 0.05);
  assert.deepEqual(t.map((x) => [x.local, +x.start.toFixed(2), +x.end.toFixed(2)]), [[0, 100, 100.7], [1, 100.5, 101]]);
});
test('assemble words to speaker blocks and txt export', () => {
  const words = [{ start: 0, end: 0.5, word: 'Haan' }, { start: 0.6, end: 1, word: 'bilkul' }, { start: 3, end: 3.4, word: 'Okay' }];
  const turns = [{ start: 0, end: 2, speaker: 'S1' }, { start: 2.5, end: 4, speaker: 'S2' }];
  const b = wordsToBlocks(assignWords(words, turns));
  assert.equal(b.length, 2);
  assert.equal(exportTxt(b, { S1: 'Rahul', S2: 'Priya' }), '[00:00:00] Rahul: Haan bilkul\n[00:00:03] Priya: Okay');
});
