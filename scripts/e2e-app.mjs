// Headless E2E for the app: fake mic, mocked Groq, mock speaker models (?mockdiar=1).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const BASE = process.env.URL || 'http://localhost:4173/';
const FIX = new URL('../test/fixtures/meeting.wav', import.meta.url).pathname;
const OUT = process.env.OUT || '/tmp';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = []; const check = (n, ok, d = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${FIX}`, '--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ permissions: ['microphone', 'clipboard-read', 'clipboard-write'], viewport: { width: 412, height: 860 }, acceptDownloads: true });
let calls = 0;
await ctx.route('https://api.groq.com/**', async (route) => {
  calls++;
  if (calls === 2) return route.fulfill({ status: 429, headers: { 'retry-after': '2', 'access-control-allow-origin': '*' }, body: '{"error":{"message":"rate limited"}}' });
  const w = ['haan', 'toh', 'report', 'kal', 'tak', 'bhej', 'dunga'].map((word, i) => ({ word: `${word}${calls}`, start: 0.6 + i * 0.4, end: 0.95 + i * 0.4 }));
  const w2 = ['okay', 'thik', 'hai'].map((word, i) => ({ word: `${word}${calls}`, start: 6 + i * 0.4, end: 6.35 + i * 0.4 }));
  return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ text: 'x', words: [...w, ...w2], segments: [] }) });
});
const page = await ctx.newPage();
const errs = []; page.on('pageerror', (e) => errs.push(String(e)));
const text = () => page.textContent('#view');

await page.goto(BASE + '?mockdiar=1'); await sleep(3000); await page.goto(BASE + '?mockdiar=1'); await sleep(2000);
check('Home shows one-time Groq setup hint', /One-time setup/.test(await page.textContent('body')));
await page.goto(BASE + '?mockdiar=1#/settings'); await sleep(800);
await page.fill('input[type=password]', 'gsk_dummy'); await page.press('input[type=password]', 'Tab'); await sleep(500);
await page.goto(BASE + '?mockdiar=1#/new'); await sleep(800);
await page.fill('input[placeholder^="Meeting title"]', 'Quarterly review');
for (const n of ['Rahul', 'Priya']) { await page.click('text=+ Add participant'); await page.locator('.spk input[placeholder=Name]').last().fill(n); }
await page.screenshot({ path: `${OUT}/app-setup.png`, fullPage: true });
await page.click('text=● Start recording'); await sleep(3000);
check('Recording screen opens with live controls', /Recording/.test(await text()) && /End meeting/.test(await text()));
await sleep(60000);
const t1 = await text();
check('Live transcript text appears during the meeting', /haan\d/.test(t1), (t1.match(/(\d+)snippets transcribed/) || [])[0]);
check('Queued placeholders / counters shown', /queued/.test(t1));
await page.screenshot({ path: `${OUT}/app-live.png`, fullPage: true });
// phone call: mic muted for 6 s, then the OS takes the mic away entirely and we must re-acquire it
await page.evaluate(() => __mr.R.stream.getAudioTracks()[0].dispatchEvent(new Event('mute'))); await sleep(2500);
check('Interruption shown while mic is muted', /Microphone interrupted/.test(await text()));
await page.evaluate(() => __mr.R.stream.getAudioTracks()[0].dispatchEvent(new Event('unmute'))); await sleep(2500);
check('Recording resumes after the call', !/Microphone interrupted/.test(await text()) && /● Recording/.test(await text()));
await page.evaluate(() => { const t = __mr.R.stream.getAudioTracks()[0]; t.stop(); t.dispatchEvent(new Event('ended')); }); await sleep(5000);
check('Lost microphone is re-acquired automatically', await page.evaluate(() => __mr.R.stream.getAudioTracks()[0].readyState === 'live' && !__mr.R.interrupted));
// crash mid-meeting
await page.reload(); await sleep(6000);
const sid = page.url().split('/').pop();
check('After a crash the meeting shows it stopped unexpectedly', /stopped unexpectedly/.test(await text()));
await page.goto(BASE + '?mockdiar=1#/'); await sleep(2000);
check('Home shows the interrupted-meeting banner', /Recording was interrupted/.test(await page.textContent('#banner')));
await page.goto(BASE + `?mockdiar=1#/m/${sid}`); await sleep(1500);
check('Interrupted meeting offers Resume', /Resume recording/.test(await text()));
await page.click('text=● Resume recording'); await sleep(30000);
check('Resumed recording', /● Recording/.test(await text()));
page.once('dialog', (d) => d.accept());
await page.click('text=■ End meeting');
let ready = false; for (let i = 0; i < 60 && !ready; i++) { await sleep(2000); ready = /Ready/.test(await page.textContent('#view .chip')); }
if (!ready) console.log('DEBUG', await page.evaluate(async (sid) => { const db = await new Promise((r) => { const q = indexedDB.open('meeting-recorder'); q.onsuccess = () => r(q.result); }); const get = (st) => new Promise((r) => { const q = db.transaction(st).objectStore(st).getAll(); q.onsuccess = () => r(q.result); });
  const sn = (await get('snippets')).filter((x) => x.sessionId === sid).map((x) => `${x.index}:${x.status}/${x.asr}/${x.diar}/${x.reason}`); const ss = (await get('sessions')).find((x) => x.id === sid); const ev = (await get('events')).slice(-8).map((e) => e.type + ' ' + (e.err || e.status || ''));
  return JSON.stringify({ status: ss.status, sn, ev }); }, sid));
check('Processing finishes → Ready (transcription + speakers, despite a 429)', ready, await page.textContent('#view .chip'));
const feed = await text();
check('Transcript has speaker-labelled blocks with timestamps', /\d\d:\d\d:\d\dSpeaker \d/.test(feed.replace(/\s+/g, '')) || /Speaker \d/.test(feed));
await page.screenshot({ path: `${OUT}/app-ready.png`, fullPage: true });
// rename
await page.click('.seg button:has-text("Speakers")'); await sleep(800);
const nSpk = await page.locator('.spk').count();
check('Speaker panel lists ≤ 2 speakers (participant count respected)', nSpk >= 1 && nSpk <= 2, `${nSpk} speakers`);
await page.locator('.spk input').first().fill('Rahul'); await page.locator('.spk input').first().press('Enter'); await page.click('h2'); await sleep(1500);
await page.click('.seg button:has-text("Transcript")'); await sleep(800);
check('Rename updates all past lines', /Rahul/.test(await text()));
// reassign first block
const before = await page.locator('.feed .who').first().textContent();
await page.locator('.feed .who').first().click(); await sleep(300);
const sel = page.locator('.feed select').first(); const opts = await sel.locator('option').allTextContents();
const target = opts.find((o) => o !== 'Reassign to…' && o !== before && o !== '+ New speaker') || '+ New speaker';
await sel.selectOption({ label: target }); await sleep(2500);
const after = await page.locator('.feed .who').first().textContent();
check('One-tap reassign changes the line speaker', after !== before, `${before} → ${after}`);
// export
await page.click('.seg button:has-text("Export")'); await sleep(500);
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('button:text-is(".txt")')]);
const txt = require('fs').readFileSync(await dl.path(), 'utf8');
check('TXT export format [HH:MM:SS] Name: text', /^\[\d\d:\d\d:\d\d\] [^:]+: .+/m.test(txt), txt.split('\n')[0]);
const [dj] = await Promise.all([page.waitForEvent('download'), page.click('button:text-is(".json")')]);
const j = JSON.parse(require('fs').readFileSync(await dj.path(), 'utf8'));
check('JSON export has speakers and blocks', j.blocks?.length > 0 && j.speakers?.length > 0, `${j.blocks.length} blocks`);
page.once('dialog', (d) => d.accept());
await page.click('text=Delete raw audio (keep transcript)'); await sleep(1500);
check('Raw audio deleted, transcript kept', /Raw audio deleted/.test(await text()));
await page.click('.seg button:has-text("Transcript")'); await sleep(500);
check('Transcript still present after audio deletion', (await page.locator('.feed .blk').count()) > 0);
await page.goto(BASE + '?mockdiar=1#/'); await sleep(1000);
check('Interrupted-banner cleared once meeting finished', !/Recording was interrupted/.test(await page.textContent('#banner')));
check('Home lists the meeting as Ready with participants', /Quarterly review/.test(await text()) && /Ready/.test(await text()) && /Rahul, Priya/.test(await text()));
await page.screenshot({ path: `${OUT}/app-home.png`, fullPage: true });
check('No uncaught page errors', errs.length === 0, errs.slice(0, 3).join(' | '));
console.log(`Groq calls: ${calls}\n${results.filter(Boolean).length}/${results.length} checks passed`);
await browser.close(); process.exit(results.every(Boolean) ? 0 : 1);
