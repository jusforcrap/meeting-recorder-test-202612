import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTranscript } from '../app/lib/assembly.js';
import { clusterLarge } from '../src/lib/cluster.js';

let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const voice = () => Float32Array.from({ length: 64 }, rnd);
const near = (v, n = 0.4) => Float32Array.from(v, (x) => x + rnd() * n);
const A = voice(), B = voice();

// two snippets; snippet 1: Rahul 0-5 s then Priya 5-10 s; snippet 2: Priya only
function fixture() {
  const snippets = [{ id: 'm:0', index: 0, wallStart: 1_000_000 }, { id: 'm:1', index: 1, wallStart: 1_020_000 }];
  const transcripts = new Map([
    ['m:0', { words: [{ word: 'haan', start: 0.5, end: 1 }, { word: 'theek', start: 1.1, end: 1.5 }, { word: 'okay', start: 5.5, end: 6 }, { word: 'chalo', start: 6.1, end: 6.6 }] }],
    ['m:1', { words: [{ word: 'next', start: 0.2, end: 0.6 }, { word: 'point', start: 0.7, end: 1.1 }] }],
  ]);
  const items = (emb, w, l) => ({ window: w, local: l, weight: 10, emb });
  const diars = new Map([
    ['m:0', { turns: [{ start: 0, end: 5, local: 0, window: 0 }, { start: 5, end: 10, local: 1, window: 0 }], items: [items(near(A), 0, 0), items(near(B), 0, 1)] }],
    ['m:1', { turns: [{ start: 0, end: 3, local: 0, window: 0 }], items: [items(near(B), 0, 0)] }],
  ]);
  return { snippets, transcripts, diars };
}

test('speaker-attributed blocks across snippets, consistent ids', () => {
  const { snippets, transcripts, diars } = fixture();
  const r = buildTranscript(snippets, transcripts, diars, { threshold: 0.5, minSec: 0 });
  assert.equal(r.speakers.length, 2);
  assert.equal(r.blocks.length, 3);
  assert.equal(r.blocks[0].text, 'haan theek');
  assert.equal(r.blocks[1].speakerId, r.blocks[2].speakerId, 'same voice in snippet 2 keeps its id');
  assert.notEqual(r.blocks[0].speakerId, r.blocks[1].speakerId);
});
test('ids and names stay stable on rebuild; voice-sample profiles name speakers', () => {
  const { snippets, transcripts, diars } = fixture();
  const first = buildTranscript(snippets, transcripts, diars, { threshold: 0.5, minSec: 0, profiles: [{ name: 'Priya', emb: near(B) }] });
  const priya = first.speakers.find((s) => s.name === 'Priya');
  assert.ok(priya);
  const prev = first.speakers.map((s) => (s.id === priya.id ? s : { ...s, name: 'Rahul' }));
  const again = buildTranscript(snippets, transcripts, diars, { threshold: 0.5, minSec: 0, prevSpeakers: prev });
  assert.deepEqual(again.speakers.map((s) => [s.id, s.name]).sort(), prev.map((s) => [s.id, s.name]).sort());
});
test('manual reassignment and merges override clustering', () => {
  const { snippets, transcripts, diars } = fixture();
  const r = buildTranscript(snippets, transcripts, diars, { threshold: 0.5, minSec: 0 });
  const [a, b] = [r.blocks[0].speakerId, r.blocks[1].speakerId];
  const o = buildTranscript(snippets, transcripts, diars, { threshold: 0.5, minSec: 0, prevSpeakers: r.speakers, overrides: { [r.blocks[0].keys[0]]: b } });
  assert.ok(o.blocks.every((x) => x.speakerId === b), 'reassigned line now belongs to the other speaker');
  const m = buildTranscript(snippets, transcripts, diars, { threshold: 0.5, minSec: 0, prevSpeakers: r.speakers, merges: { [b]: a } });
  assert.ok(m.blocks.every((x) => x.speakerId === a));
});
test('transcribed but not yet diarised snippets show as pending', () => {
  const { snippets, transcripts } = fixture();
  const r = buildTranscript(snippets, transcripts, new Map(), {});
  assert.ok(r.blocks.every((b) => b.speakerId === 'pending'));
});
test('clusterLarge handles a 6-hour meeting worth of embeddings quickly', () => {
  const voices = [voice(), voice(), voice(), voice(), voice()];
  const items = []; for (let i = 0; i < 3000; i++) items.push({ emb: near(voices[i % 5], 0.6), weight: 3 });
  const t0 = performance.now(); const l = clusterLarge(items, 0.45, 5); const ms = performance.now() - t0;
  assert.equal(new Set(l).size, 5); assert.ok(ms < 5000, `took ${ms} ms`);
  for (let v = 0; v < 5; v++) assert.equal(new Set(l.filter((_, i) => i % 5 === v)).size, 1);
});
