// Headless browser E2E: fake mic (test/fixtures/meeting.wav), mocked Groq API, crash-recovery via reload.
// Usage: npm run build && npx vite preview --port 4173 & node scripts/e2e.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const URL0 = process.env.URL || 'http://localhost:4173/testkit/';
const FIX = new URL('../test/fixtures/meeting.wav', import.meta.url).pathname;
const FIX_SHORT = new URL('../test/fixtures/meeting-short.wav', import.meta.url).pathname; // < 45 s = one chunk per mode
const OUT = process.env.OUT || '/tmp';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${FIX}`, '--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ permissions: ['microphone'], viewport: { width: 420, height: 900 } });
// Mock Groq: first transcription request → 429, then success with word timestamps.
let groqCalls = 0, first429 = true;
await ctx.route('https://api.groq.com/**', async (route) => {
  groqCalls++;
  const url = route.request().url();
  if (url.includes('/chat/completions')) return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ choices: [{ message: { content: 'namaste sab log aaj ki meeting mein' } }] }) });
  if (first429) { first429 = false; return route.fulfill({ status: 429, contentType: 'application/json', headers: { 'retry-after': '2', 'access-control-allow-origin': '*', 'access-control-expose-headers': 'retry-after, x-ratelimit-remaining-requests' }, body: '{"error":{"message":"Rate limit reached. Please try again in 2s"}}' }); }
  const words = [['नमस्ते', 0, 0.5], ['सब', 0.5, 0.8], ['लोग', 0.8, 1.1], ['meeting', 1.2, 1.7]].map(([word, start, end]) => ({ word, start, end }));
  return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'x-ratelimit-remaining-requests', 'x-ratelimit-remaining-requests': '1999' }, body: JSON.stringify({ text: 'नमस्ते सब लोग meeting', language: 'hindi', words, segments: [] }) });
});
const page = await ctx.newPage();
const errors = []; page.on('pageerror', (e) => errors.push(String(e))); page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

// ---- T0 ----
await page.goto(URL0); await sleep(2500); await page.goto(URL0 + '#device'); await sleep(4000);
const t0 = await page.$$eval('tbody tr', (rows) => rows.map((r) => [...r.children].map((c) => c.textContent)));
const req = t0.filter((r) => !r[0].includes('(optional)'));
check('T0 all required capability checks pass in Chromium', req.every((r) => r[2] === 'PASS'), req.filter((r) => r[2] !== 'PASS').map((r) => r[0]).join(', '));
check('T0 cross-origin isolated (WASM threads) via service worker', t0.some((r) => r[0].startsWith('WASM threads') && r[1] === 'true'));
await page.screenshot({ path: `${OUT}/e2e-t0.png`, fullPage: true });

// ---- settings: Groq key ----
await page.click('nav button[data-id=settings]'); await sleep(300);
await page.fill('input[type=password]', 'gsk_test_dummy'); await sleep(300);

// ---- T1 session A: crash mid-recording ----
await page.click('nav button[data-id=record]'); await sleep(500);
await page.fill('input[placeholder^="Test name"]', 'crash-test'); 
await page.click('text=Start recording'); await sleep(50000);
const liveA = await page.$$eval('.stat', (s) => s.map((x) => x.textContent));
console.log('  live stats before crash:', liveA.join(' | '));
await page.reload(); await sleep(6000); // simulates the tab being killed
const banner = await page.textContent('#banner');
check('T1 crash detected and in-progress snippet recovered after reload', /ended unexpectedly/.test(banner) && /recovered/.test(banner), banner.trim().slice(0, 160));

// ---- T1 session B: normal run with upload, pause/resume, stop ----
await page.click('nav button[data-id=record]'); await sleep(500);
await page.fill('input[placeholder^="Test name"]', 'normal-run');
await page.click('text=Upload snippets to Groq during recording');
await page.click('text=Start recording'); await sleep(70000);
await page.click('button:has-text("Pause")'); await sleep(5000);
await page.click('button:has-text("Resume")'); await sleep(30000);
// simulate an incoming call: mic track muted for 6 s, then the OS kills the track and we must re-acquire it
await page.evaluate(() => { const t = __p0.R.stream.getAudioTracks()[0]; t.dispatchEvent(new Event('mute')); });
await sleep(6000);
await page.evaluate(() => { const t = __p0.R.stream.getAudioTracks()[0]; t.dispatchEvent(new Event('unmute')); });
await sleep(10000);
await page.evaluate(() => { const t = __p0.R.stream.getAudioTracks()[0]; t.stop(); t.dispatchEvent(new Event('ended')); });
await sleep(25000);
await page.screenshot({ path: `${OUT}/e2e-t1-live.png`, fullPage: true });
await page.click('text=End session'); await sleep(8000);
await page.click('button:has-text("normal-run")'); await sleep(1500);
const rep = await page.$$eval('.card table tbody tr', (rows) => rows.map((r) => [...r.children].map((c) => c.textContent)));
console.log('  report:'); rep.forEach((r) => console.log('   ', r.join(' | ')));
const row = (p) => rep.find((r) => r[0].startsWith(p));
check('T1 audio coverage 99.5–100.5% (pause excluded)', row('Audio coverage')?.[2] === 'PASS' && parseFloat(row('Audio coverage')?.[1]) <= 100.5, row('Audio coverage')?.[1]);
check('T1 no capture gaps', row('No single capture gap')?.[2] === 'PASS', row('No single capture gap')?.[1]);
check('T1 snippets ≤ 45 s', row('Every snippet')?.[2] === 'PASS', row('Every snippet')?.[1]);
check('T1 VAD CPU < 10%', row('VAD CPU')?.[2] === 'PASS', row('VAD CPU')?.[1]);
check('T1 interruptions: mute/unmute and track loss recovered', row('Interruptions')?.[2] !== 'FAIL' && /2 interruptions, 2 resumes, 0 failed/.test(row('Interruptions')?.[1] || ''), row('Interruptions')?.[1]);
check('T1 live upload: all snippets transcribed despite a 429', row('Live upload')?.[2] === 'PASS', row('Live upload')?.[1]);
await page.screenshot({ path: `${OUT}/e2e-t1-report.png`, fullPage: true });
const crashRep = await (async () => { await page.click('button:has-text("crash-test")'); await sleep(1500); return page.$$eval('.card table tbody tr', (rows) => rows.map((r) => [...r.children].map((c) => c.textContent)).filter((r) => r[0].startsWith('No snippets lost') || r[0].startsWith('Session ended'))); })();
check('T1 crash-test report: nothing lost, crash flagged', crashRep.some((r) => /0 lost, [1-9]/.test(r[1])) && crashRep.some((r) => /crashed/.test(r[1])), crashRep.map((r) => r[1]).join(' / '));

// ---- T2 with mocked Groq ----
first429 = true;
await page.click('nav button[data-id=transcribe]'); await sleep(500);
await page.setInputFiles('input[type=file]', FIX_SHORT); await sleep(2500);
await page.fill('textarea >> nth=0', 'नमस्ते सब लोग meeting');
await page.click('text=Run bake-off');
await page.waitForSelector('text=Summary', { timeout: 120000 });
const sum = await page.$$eval('.card table tbody tr', (rows) => rows.map((r) => [...r.children].map((c) => c.textContent)));
console.log('  T2 summary:'); sum.forEach((r) => console.log('   ', r.join(' | ')));
check('T2 bake-off runs all modes, retries 429, computes WER', sum.length >= 7 && sum.some((r) => r[1] === '0.0%'));
await page.screenshot({ path: `${OUT}/e2e-t2.png`, fullPage: true });

// ---- T3: models unreachable in this sandbox → must fail gracefully ----
await page.click('nav button[data-id=diarize]'); await sleep(500);
await page.setInputFiles('input[type=file] >> nth=0', FIX); await sleep(2500);
await page.click('button:text-is("Run once")');
await page.waitForFunction(() => [...document.querySelectorAll('pre')].some((p) => p.textContent.includes('ERROR')), null, { timeout: 60000 }).catch(() => {});
const t3log = (await page.$$eval('pre', (ps) => ps.map((p) => p.textContent))).join('\n');
check('T3 reports model-download failure clearly (HF blocked in sandbox)', /Could not download the speaker models/.test(t3log), (t3log.match(/ERROR.*/) || [''])[0].slice(0, 140));

check('No uncaught page errors', errors.filter((e) => !/huggingface|Failed to load resource|net::ERR|403/.test(e)).length === 0, errors.slice(0, 5).join(' || ').slice(0, 400));
console.log(`\nGroq mock calls: ${groqCalls}`);
console.log(`${results.filter((r) => r.ok).length}/${results.length} checks passed`);
await browser.close();
process.exit(results.every((r) => r.ok) ? 0 : 1);
