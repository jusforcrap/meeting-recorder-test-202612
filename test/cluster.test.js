import test from 'node:test';
import assert from 'node:assert/strict';
import { agglomerative, centroids, matchEnrolled } from '../src/lib/cluster.js';

let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const speaker = (dim = 64) => Float32Array.from({ length: dim }, rnd);
const near = (v, noise) => Float32Array.from(v, (x) => x + rnd() * noise);

test('recovers 4 speakers from noisy embeddings, consistent across a long session', () => {
  const spk = [speaker(), speaker(), speaker(), speaker()];
  const truth = [], items = [];
  for (let i = 0; i < 400; i++) { const s = i % 7 === 0 ? 3 : (i * 31) % 3; truth.push(s); items.push({ emb: near(spk[s], 0.6), weight: 1 }); }
  const labels = agglomerative(items, 0.5);
  assert.equal(new Set(labels).size, 4);
  const map = {}; truth.forEach((t, i) => { (map[t] ??= new Set()).add(labels[i]); });
  for (const s of Object.values(map)) assert.equal(s.size, 1, 'each true speaker in exactly one cluster');
});
test('enrollment names clusters', () => {
  const a = speaker(), b = speaker();
  const items = [a, a, b, b].map((v) => ({ emb: near(v, 0.3) }));
  const labels = agglomerative(items, 0.5);
  const m = matchEnrolled(centroids(items, labels), [{ name: 'Priya', emb: near(b, 0.3) }, { name: 'Rahul', emb: near(a, 0.3) }]);
  assert.equal(m[labels[0]].name, 'Rahul'); assert.equal(m[labels[2]].name, 'Priya');
});

test('phantom fragments are folded into real speakers (2 real + short edge clips)', async () => {
  const { mergeSmallClusters } = await import('../src/lib/cluster.js');
  const a = speaker(), b = speaker();
  const items = [];
  for (let i = 0; i < 20; i++) items.push({ emb: near(i % 2 ? a : b, 0.5), weight: 4 });
  for (let i = 0; i < 5; i++) items.push({ emb: near(i % 2 ? a : b, 2.5), weight: 0.8 }); // noisy short fragments
  const raw = agglomerative(items, 0.5);
  const merged = mergeSmallClusters(items, raw, 8);
  assert.ok(new Set(raw).size > 2, 'noisy fragments create extra clusters');
  assert.equal(new Set(merged).size, 2);
});
test('maxClusters forces the known participant count', () => {
  const s = [speaker(), speaker(), speaker()];
  const items = []; for (let i = 0; i < 30; i++) items.push({ emb: near(s[i % 3], 0.4), weight: 2 });
  assert.equal(new Set(agglomerative(items, 0.99, 2)).size, 2);
  assert.equal(new Set(agglomerative(items, 0.99, 0)).size, 30);
});
