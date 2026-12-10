import { kv } from './lib/db.js';
export const DEFAULTS = {
  groqKey: '', asrModel: 'whisper-large-v3', asrLanguage: 'hi',
  asrPrompt: 'Yeh ek office meeting hai jisme Hindi aur English mix hai. Okay, so let us discuss the agenda. हम कल तक report भेज देंगे।',
  llmModel: 'llama-3.3-70b-versatile', cloudUrl: '',
  segModel: 'onnx-community/pyannote-segmentation-3.0', embModel: 'onnx-community/wespeaker-voxceleb-resnet34-LM',
};
let cache = null;
export async function getSettings() { if (!cache) cache = { ...DEFAULTS, ...((await kv.get('settings')) || {}) }; return cache; }
export async function saveSettings(patch) { cache = { ...(await getSettings()), ...patch }; await kv.set('settings', cache); return cache; }
