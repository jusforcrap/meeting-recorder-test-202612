import { kv } from './db.js';
export const OUTPUT_FORMATS = {
  roman: { label: 'Romanised Hinglish (e.g. "haan, kal report bhej dunga")', model: 'whisper-large-v3', language: 'en', prompt: 'roman' },
  native: { label: 'Devanagari for Hindi + English words', model: 'whisper-large-v3' },
  english: { label: 'Translated to English', model: 'whisper-large-v3', translate: true },
};
export const DEFAULTS = {
  groqKey: '', outputFormat: 'roman',
  romanPrompt: 'Haan, toh aaj ki meeting mein hum quarterly report discuss karenge. Okay, let us start. Rahul, aap pehle update de do, phir Priya.',
  // speech detection / snippets (PRD 3.1)
  posThreshold: 0.4, negThreshold: 0.25, minSpeechMs: 300, pauseSplitMs: 1500, minSnippetMs: 10000, maxSnippetMs: 45000, discardSilenceMs: 4000, prerollMs: 500,
  // speakers
  speakerThreshold: 0.43, minSpeakerSec: 8,
  segModel: 'onnx-community/pyannote-segmentation-3.0', embModel: 'onnx-community/wespeaker-voxceleb-resnet34-LM',
  llmModel: 'llama-3.3-70b-versatile', minWordsPerSec: 0.8,
  lowStorageMB: 500, keepScreenOn: false, keepFullRecording: true, mockDiarization: false,
};
let cache = null;
export async function getSettings() { if (!cache) cache = { ...DEFAULTS, ...((await kv.get('settings')) || {}) }; return cache; }
export async function saveSettings(patch) { cache = { ...(await getSettings()), ...patch }; await kv.set('settings', cache); return cache; }
export function segConfig(s) { return { posThreshold: s.posThreshold, negThreshold: s.negThreshold, minSpeechMs: s.minSpeechMs, pauseSplitMs: s.pauseSplitMs, minSnippetMs: s.minSnippetMs, maxSnippetMs: s.maxSnippetMs, discardSilenceMs: s.discardSilenceMs, prerollMs: s.prerollMs }; }
