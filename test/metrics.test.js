import test from 'node:test';
import assert from 'node:assert/strict';
import { wer, cer, der, parseTurns, normalizeText } from '../src/lib/metrics.js';

test('normalisation strips punctuation and danda', () => {
  assert.equal(normalizeText('Haan, ठीक है। OK!'), 'haan ठीक है ok');
});
test('WER basic', () => {
  assert.equal(wer('kal meeting hai', 'kal meeting hai'), 0);
  assert.equal(wer('kal meeting hai', 'kal meting hai'), 1 / 3);
  assert.equal(wer('a b c d', 'a c d'), 0.25);
});
test('CER on Devanagari', () => {
  assert.equal(cer('नमस्ते', 'नमस्ते'), 0);
  assert.ok(cer('नमस्ते', 'नमस्त') > 0);
});
test('DER perfect with label permutation is 0', () => {
  const ref = parseTurns('0 5 Rahul\n5 10 Priya\n10 12 Rahul');
  const hyp = [{ start: 0, end: 5, speaker: 'S2' }, { start: 5, end: 10, speaker: 'S1' }, { start: 10, end: 12, speaker: 'S2' }];
  const r = der(ref, hyp);
  assert.equal(r.der, 0); assert.equal(r.mapping.S2, 'Rahul');
});
test('DER counts confusion, miss and false alarm', () => {
  const ref = parseTurns('0 10 A\n10 20 B');
  const hyp = [{ start: 0, end: 15, speaker: 'x' }, { start: 15, end: 25, speaker: 'y' }];
  const r = der(ref, hyp);
  assert.ok(Math.abs(r.confusion - 0.25) < 0.01); assert.ok(Math.abs(r.falseAlarm - 0.25) < 0.01);
});
test('parseTurns supports mm:ss and RTTM', () => {
  assert.deepEqual(parseTurns('01:00 01:30 Rahul Kumar')[0], { start: 60, end: 90, speaker: 'Rahul Kumar' });
  assert.equal(parseTurns('SPEAKER f 1 2.0 3.0 <NA> <NA> spk1 <NA> <NA>')[0].end, 5);
});
