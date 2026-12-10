import test from 'node:test';
import assert from 'node:assert/strict';
import { Segmenter } from '../src/lib/segmenter.js';

const F = 32; // ms per frame
const fr = (ms) => Math.round(ms / F);
// Build a prob sequence from [ [ms, prob], ... ]
function seq(parts) { const o = []; for (const [ms, p] of parts) for (let i = 0; i < fr(ms); i++) o.push(p); return o; }
function run(probs, cfg) {
  const s = new Segmenter(cfg), ev = [];
  probs.forEach((p, i) => ev.push(...s.push(i, p)));
  ev.push(...s.flush(probs.length));
  return ev.filter((e) => e.type === 'close');
}

test('pure silence produces no snippets', () => {
  assert.equal(run(seq([[60000, 0.01]])).length, 0);
});
test('pre-roll of 0.5 s is included before speech onset', () => {
  const c = run(seq([[5000, 0], [3000, 0.9], [6000, 0]]));
  assert.equal(c.length, 1);
  assert.equal(c[0].start, fr(5000) - fr(500));
  assert.ok(c[0].keep);
});
test('long silence (>=4 s) ends the snippet and trims trailing silence to 300 ms', () => {
  const c = run(seq([[1000, 0], [3000, 0.9], [8000, 0]]));
  const speechEnd = fr(1000) + fr(3000);
  assert.equal(c[0].reason, 'silence');
  assert.equal(c[0].end, speechEnd + Math.round(300 / F));
});
test('1.5 s pause does NOT split before 10 s minimum', () => {
  const c = run(seq([[4000, 0.9], [1600, 0], [4000, 0.9], [5000, 0]]));
  assert.equal(c.length, 1);
});
test('1.5 s pause splits once snippet >= 10 s', () => {
  const c = run(seq([[11000, 0.9], [1600, 0], [5000, 0.9], [5000, 0]]));
  assert.equal(c.length, 2);
  assert.equal(c[0].reason, 'pause');
});
test('hard cap forces split during monologue; audio stays contiguous', () => {
  const probs = seq([[130000, 0.9]]);
  probs[fr(44000)] = 0.1; // a dip inside the search window
  const c = run(probs);
  assert.ok(c.length >= 3);
  assert.equal(c[0].reason, 'maxlen');
  assert.equal(c[0].end, fr(44000)); // cut at dip
  for (let i = 1; i < c.length; i++) assert.equal(c[i].start, c[i - 1].end);
  for (const s of c) assert.ok((s.end - s.start) * F <= 45000 + F);
});
test('short blips are discarded (keep=false)', () => {
  const c = run(seq([[2000, 0], [200, 0.9], [6000, 0]]));
  assert.equal(c.length, 1); assert.equal(c[0].keep, false);
});
test('hysteresis: probs between thresholds keep the current state', () => {
  const c = run(seq([[3000, 0.9], [3000, 0.4], [6000, 0]]));
  assert.equal(c.length, 1);
  assert.equal(c[0].end, fr(6000) + Math.round(300 / F));
});
test('pre-roll never overlaps the previous snippet', () => {
  const c = run(seq([[2000, 0.9], [4100, 0], [2000, 0.9], [6000, 0]]), { prerollMs: 3000 });
  assert.equal(c.length, 2);
  assert.ok(c[1].start >= c[0].end);
});
test('flush (pause/interruption) closes open snippet', () => {
  const s = new Segmenter(); let ev = [];
  for (let i = 0; i < 100; i++) ev.push(...s.push(i, 0.9));
  ev = ev.concat(s.flush(100));
  const c = ev.filter((e) => e.type === 'close');
  assert.equal(c.length, 1); assert.equal(c[0].reason, 'flush'); assert.equal(c[0].end, 100);
});
test('6-hour synthetic meeting: all snippets within limits, no overlaps', () => {
  const s = new Segmenter(); const closes = [];
  let x = 12345; const rnd = () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  let frame = 0, speaking = false, left = 0;
  const total = fr(6 * 3600 * 1000);
  for (; frame < total; frame++) {
    if (left-- <= 0) { speaking = rnd() < 0.6; left = fr(speaking ? 2000 + rnd() * 60000 : 300 + rnd() * 8000); }
    for (const e of s.push(frame, speaking ? 0.8 + rnd() * 0.2 : rnd() * 0.3)) if (e.type === 'close') closes.push(e);
  }
  closes.push(...s.flush(frame).filter((e) => e.type === 'close'));
  assert.ok(closes.length > 300);
  for (let i = 0; i < closes.length; i++) {
    assert.ok((closes[i].end - closes[i].start) * F <= 45000 + F, 'max length');
    if (i) assert.ok(closes[i].start >= closes[i - 1].end, 'no overlap');
  }
});
