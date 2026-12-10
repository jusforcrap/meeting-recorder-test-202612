// T3 worker: on-device speaker detection. pyannote-segmentation-3.0 (local turns per 10 s window)
// + WeSpeaker ResNet34 embeddings per local speaker; clustering happens on the main thread (cheap).
import { env, AutoProcessor, AutoModelForAudioFrameClassification, AutoModel } from '@huggingface/transformers';
import { decodePowerset, framesToTurns, soloMask } from '../lib/powerset.js';

let seg, segProc, emb, embProc;
const SR = 16000;

async function load({ base, segModel, embModel, dtype, threads }) {
  env.allowLocalModels = false;
  env.backends.onnx.wasm.wasmPaths = { mjs: base + 'ort/ort-wasm-simd-threaded.mjs', wasm: base + 'ort/ort-wasm-simd-threaded.wasm' };
  env.backends.onnx.wasm.numThreads = threads;
  const progress = (p) => p.status === 'progress' && postMessage({ type: 'load-progress', file: p.file, loaded: p.loaded, total: p.total });
  const t0 = performance.now();
  [segProc, seg, embProc, emb] = await Promise.all([
    AutoProcessor.from_pretrained(segModel, { progress_callback: progress }),
    AutoModelForAudioFrameClassification.from_pretrained(segModel, { dtype: 'fp32', device: 'wasm', progress_callback: progress }),
    AutoProcessor.from_pretrained(embModel, { progress_callback: progress }),
    AutoModel.from_pretrained(embModel, { dtype, device: 'wasm', progress_callback: progress }),
  ]);
  return performance.now() - t0;
}

async function embed(samples) {
  const inputs = await embProc(samples);
  const out = await emb(inputs);
  const t = out.embeddings ?? out.last_hidden_state ?? Object.values(out)[0];
  return Float32Array.from(t.data);
}

/** Process one window: returns local turns + one embedding per local speaker (solo speech only). */
async function processWindow(samples, offsetSec, minEmbSec) {
  const t0 = performance.now();
  const inputs = await segProc(samples);
  const { logits } = await seg(inputs);
  const [, nFrames, nClasses] = logits.dims;
  const active = decodePowerset(logits.data, nFrames, nClasses);
  const frameSec = samples.length / SR / nFrames;
  const turns = framesToTurns(active, frameSec, offsetSec);
  const tSeg = performance.now() - t0;
  const embs = [];
  for (const spk of [0, 1, 2]) {
    const mask = soloMask(active, spk);
    const n = mask.filter(Boolean).length;
    if (n * frameSec < minEmbSec) continue;
    const buf = new Float32Array(Math.ceil(n * frameSec * SR) + SR); let o = 0;
    for (let f = 0; f < nFrames; f++) if (mask[f]) { const a = Math.floor(f * frameSec * SR), b = Math.min(samples.length, Math.floor((f + 1) * frameSec * SR)); buf.set(samples.subarray(a, b), o); o += b - a; }
    embs.push({ local: spk, emb: await embed(buf.subarray(0, o)), weight: o / SR });
  }
  return { turns, embs, tSeg, tEmb: performance.now() - t0 - tSeg };
}

self.onmessage = async (e) => {
  const d = e.data;
  try {
    if (d.type === 'load') postMessage({ type: 'loaded', ms: await load(d) });
    else if (d.type === 'run') {
      const { samples, windowSec = 10, minEmbSec = 1.0, passId } = d;
      const win = windowSec * SR, turns = [], items = [];
      let tSeg = 0, tEmb = 0; const t0 = performance.now();
      for (let w = 0, k = 0; w < samples.length; w += win, k++) {
        const chunk = samples.subarray(w, Math.min(samples.length, w + win));
        if (chunk.length < SR) break;
        const r = await processWindow(chunk, w / SR, minEmbSec);
        tSeg += r.tSeg; tEmb += r.tEmb;
        for (const t of r.turns) turns.push({ ...t, window: k });
        for (const x of r.embs) items.push({ ...x, window: k });
        if (k % 3 === 0) postMessage({ type: 'progress', passId, doneSec: Math.min(samples.length, w + win) / SR, totalSec: samples.length / SR, elapsedMs: performance.now() - t0 });
      }
      postMessage({ type: 'result', passId, turns, items, ms: performance.now() - t0, tSeg, tEmb, audioSec: samples.length / SR });
    } else if (d.type === 'embed') { // enrollment: average over 3 s windows
      const s = d.samples, w = 3 * SR, step = 1.5 * SR, vs = [];
      for (let o = 0; o + w <= s.length || (o === 0 && s.length > SR); o += step) vs.push(await embed(s.subarray(o, Math.min(s.length, o + w))));
      const avg = new Float32Array(vs[0].length); for (const v of vs) { const n = Math.hypot(...v) || 1; v.forEach((x, i) => (avg[i] += x / n)); }
      postMessage({ type: 'embedded', id: d.id, emb: avg });
    }
  } catch (err) {
    const net = /fetch|network|load/i.test(String(err));
    postMessage({ type: 'error', error: net && d.type === 'load' ? `Could not download the speaker models from Hugging Face (huggingface.co). The first run needs internet; afterwards they are cached. Details: ${err}` : String(err?.stack || err) });
  }
};
