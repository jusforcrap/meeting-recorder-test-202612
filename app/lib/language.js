// Language handling: Whisper auto-detects the language per snippet, but on short or noisy snippets it flips between
// related languages (one Kannada call came back as Kannada, Tamil and Telugu). So each meeting locks to the
// language most of its speech was detected as; snippets detected as something else are redone in that language.
// English is never locked or overridden: it is mixed into most Indian conversations and Whisper handles it in any mode.
export const LANGUAGES = [
  ['auto', 'Auto-detect'], ['hi', 'Hindi / Hinglish'], ['kn', 'Kannada'], ['ta', 'Tamil'], ['te', 'Telugu'], ['ml', 'Malayalam'],
  ['mr', 'Marathi'], ['bn', 'Bengali'], ['gu', 'Gujarati'], ['pa', 'Punjabi'], ['ur', 'Urdu'], ['en', 'English'],
  ['ne', 'Nepali'], ['si', 'Sinhala'], ['ar', 'Arabic'], ['fr', 'French'], ['de', 'German'], ['es', 'Spanish'], ['zh', 'Chinese'], ['ja', 'Japanese'],
];
// Whisper's language names (as Groq returns them in verbose_json) → ISO codes
const NAMES = { hindi: 'hi', kannada: 'kn', tamil: 'ta', telugu: 'te', malayalam: 'ml', marathi: 'mr', bengali: 'bn', gujarati: 'gu', punjabi: 'pa', urdu: 'ur', english: 'en', nepali: 'ne', sinhala: 'si', arabic: 'ar', french: 'fr', german: 'de', spanish: 'es', chinese: 'zh', japanese: 'ja', sanskrit: 'sa', assamese: 'as', oriya: 'or', odia: 'or' };
export function codeOf(lang) {
  if (!lang) return null; const l = String(lang).trim().toLowerCase();
  if (NAMES[l]) return NAMES[l];
  return /^[a-z]{2,3}$/.test(l) ? l : null;
}
export const nameOf = (code) => LANGUAGES.find(([c]) => c === code)?.[1].split(' /')[0] || code;
/** The meeting's working language: chosen in setup, else locked from detection, else null (still detecting). */
export const meetingLanguage = (s) => (s.language && s.language !== 'auto' ? s.language : s.lockedLanguage || null);
/**
 * dets: [{code, sec}] for transcribed snippets. Lock once ≥ 30 s of non-English speech has been detected and one
 * language has ≥ 60 % of it. Returns a code or null (keep detecting).
 */
export function decideLock(dets, { minSec = 30, share = 0.6 } = {}) {
  const by = {}; let total = 0;
  for (const d of dets) if (d.code && d.code !== 'en') { by[d.code] = (by[d.code] || 0) + d.sec; total += d.sec; }
  if (total < minSec) return null;
  const [best, sec] = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
  return sec / total >= share ? best : null;
}
/** Does this snippet's result need redoing in the meeting language? */
export const needsRedo = (detected, lang) => !!(lang && detected && detected !== lang && detected !== 'en');
export const hasNonLatin = (t) => /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(t || '');
