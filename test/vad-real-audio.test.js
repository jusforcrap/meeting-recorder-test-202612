// Integration: real Silero VAD (onnxruntime-node) + segmenter on synthetic Hinglish meeting audio.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { decodeWav } from '../src/lib/wav.js';
import { Segmenter } from '../src/lib/segmenter.js';
const require = createRequire(import.meta.url);
const FIX = new URL('./fixtures/meeting.wav', import.meta.url).pathname;

test('Silero VAD + segmenter on meeting.wav', { skip: !existsSync(FIX) && 'run test/fixtures/make-audio.sh first' }, async () => {
  const ort = require('onnxruntime-node');
  const sess = await ort.InferenceSession.create(new URL('../node_modules/@ricky0123/vad-web/dist/silero_vad_v5.onnx', import.meta.url).pathname);
  let state = new ort.Tensor('float32', new Float32Array(256), [2, 1, 128]);
  const sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);
  const { samples } = decodeWav(readFileSync(FIX));
  const seg = new Segmenter(), closes = [];
  let speechFrames = 0; const t0 = performance.now();
  const n = Math.floor(samples.length / 512);
  for (let i = 0; i < n; i++) {
    const out = await sess.run({ input: new ort.Tensor('float32', samples.slice(i * 512, i * 512 + 512), [1, 512]), state, sr });
    state = out.stateN; const p = out.output.data[0];
    if (p >= 0.5) speechFrames++;
    closes.push(...seg.push(i, p).filter((e) => e.type === 'close'));
  }
  closes.push(...seg.flush(n).filter((e) => e.type === 'close'));
  const msPerFrame = (performance.now() - t0) / n;
  const kept = closes.filter((c) => c.keep);
  const fmt = (f) => (f * 0.032).toFixed(1);
  console.log(`VAD ${msPerFrame.toFixed(3)} ms/frame (${((msPerFrame / 32) * 100).toFixed(1)}% of real time), speech ${(speechFrames * 0.032).toFixed(1)} s of ${(samples.length / 16000).toFixed(1)} s`);
  for (const c of closes) console.log(`  snippet ${fmt(c.start)}–${fmt(c.end)} s (${fmt(c.end - c.start)} s) ${c.reason}${c.keep ? '' : ' DISCARDED'}`);
  const total = kept.reduce((a, c) => a + (c.end - c.start), 0) * 0.032;
  assert.ok(kept.length >= 3, 'several snippets');
  assert.ok(kept.every((c) => (c.end - c.start) * 0.032 <= 45.05), 'max 45 s');
  assert.ok(kept.some((c) => c.reason === 'maxlen'), 'monologue force-split');
  assert.ok(total < samples.length / 16000 - 15, 'silence removed');
  assert.ok(kept[0].start * 0.032 > 2.0 && kept[0].start * 0.032 < 3.0, 'first snippet starts with ~0.5 s pre-roll before speech at 3 s');
});
