// Groq OpenAI-compatible API client: transcription, translation, chat (transliteration), with
// rate-limit header capture and retry. Runs in window or worker.
export const GROQ_BASE = 'https://api.groq.com/openai/v1';

function visibleHeaders(res) {
  const h = {};
  res.headers.forEach((v, k) => { if (/ratelimit|retry-after|x-request-id|x-groq/i.test(k)) h[k] = v; });
  return h;
}
/** Parse "Please try again in 7m12.5s" / "in 1.2s" / "in 450ms". */
export function parseRetryDelayMs(res, bodyText = '') {
  const ra = res?.headers?.get?.('retry-after');
  if (ra && !isNaN(+ra)) return +ra * 1000;
  const m = /try again in\s+(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?/i.exec(bodyText);
  if (m && (m[1] || m[2] || m[3] || m[4])) return ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000 + (+m[4] || 0);
  return null;
}
async function call(url, init, timeoutMs = 120000) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, ms: performance.now() - t0, headers: visibleHeaders(res), json, text: res.ok ? undefined : text.slice(0, 500), retryAfterMs: res.ok ? null : parseRetryDelayMs(res, text) };
  } catch (e) {
    // status 0 = network failure: offline, DNS, timeout or CORS rejection
    return { ok: false, status: 0, ms: performance.now() - t0, headers: {}, json: null, text: String(e?.name === 'AbortError' ? 'timeout' : e), networkError: true, online: typeof navigator !== 'undefined' ? navigator.onLine : null };
  } finally { clearTimeout(timer); }
}

export function transcribe({ key, blob, filename = 'audio.wav', model = 'whisper-large-v3', language, prompt, translate = false, words = true, base = GROQ_BASE }) {
  const fd = new FormData();
  fd.append('file', blob, filename); fd.append('model', model); fd.append('temperature', '0');
  fd.append('response_format', 'verbose_json');
  if (!translate) {
    if (language) fd.append('language', language);
    if (words) { fd.append('timestamp_granularities[]', 'word'); fd.append('timestamp_granularities[]', 'segment'); }
  }
  if (prompt) fd.append('prompt', prompt);
  return call(`${base}/audio/${translate ? 'translations' : 'transcriptions'}`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: fd });
}

export const TRANSLIT_PROMPT = 'You convert Hindi/Hinglish transcripts into Romanized Hinglish, the way Indians type Hindi in Latin letters on WhatsApp (e.g. "मैं कल आऊँगा" -> "main kal aaunga"). Keep English words in normal English spelling. Do NOT translate, summarize, fix grammar, or add anything. Preserve the order of words. Output only the converted text.';
export async function transliterate({ key, text, model = 'llama-3.3-70b-versatile', base = GROQ_BASE }) {
  const r = await call(`${base}/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, temperature: 0, messages: [{ role: 'system', content: TRANSLIT_PROMPT }, { role: 'user', content: text }] }),
  });
  if (r.ok) r.textOut = r.json?.choices?.[0]?.message?.content?.trim() ?? '';
  return r;
}

/** Retry on 429 / 5xx / network errors. onWait(ms, attempt, result) is called before each wait. */
export async function withRetry(fn, { maxAttempts = 4, onWait = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let last;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    last = await fn();
    last.attempts = attempt;
    if (last.ok || (last.status >= 400 && last.status < 500 && last.status !== 429 && last.status !== 408)) return last;
    if (attempt === maxAttempts) break;
    const wait = last.retryAfterMs ?? Math.min(60000, 1000 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
    await onWait(wait, attempt, last);
    await sleep(wait);
  }
  return last;
}
