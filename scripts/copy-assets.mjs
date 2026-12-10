// Copies the ONNX Runtime WASM binary and the Silero VAD model into public/ so the app is fully self-hosted.
import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('public/ort', { recursive: true }); mkdirSync('public/models', { recursive: true });
for (const f of ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'])
  cpSync(`node_modules/onnxruntime-web/dist/${f}`, `public/ort/${f}`);
cpSync('node_modules/@ricky0123/vad-web/dist/silero_vad_v5.onnx', 'public/models/silero_vad_v5.onnx');
console.log('assets copied');
