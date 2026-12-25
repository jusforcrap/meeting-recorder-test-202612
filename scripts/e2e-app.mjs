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
let calls = 0, enCalls = 0, autoCalls = 0, chatCalls = 0;
await ctx.route('https://api.groq.com/**', async (route) => {
  if (route.request().url().endsWith('/models')) return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ data: [{ id: 'whisper-large-v3' }, { id: 'qwen/qwen3.8-27b' }] }) });
  calls++;
  const req = route.request(), url = req.url(), cors = { 'access-control-allow-origin': '*' };
  if (url.includes('/chat/completions')) { // romanise numbered lines
    chatCalls++; const lines = JSON.parse(req.postData()).messages[1].content.split('\n');
    return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ choices: [{ message: { content: lines.map((l, i) => `${i + 1}: haan main kal PI bhej dunga`).join('\n') } }] }) });
  }
  if (calls === 2) return route.fulfill({ status: 429, headers: { 'retry-after': '2', ...cors }, body: '{"error":{"message":"rate limited"}}' });
  const body = req.postDataBuffer() || Buffer.alloc(0); const dur = Math.max(1, (body.length - 600) / 32000);
  const isEn = /name="language"\r\n\r\nen/.test(body.toString('latin1'));
  if (isEn) {
    enCalls++;
    if (enCalls % 3 === 0) return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ text: 'I will send you the PI.', words: [{ word: 'I', start: 0.5, end: 0.7 }, { word: 'will', start: 0.7, end: 0.9 }, { word: 'send', start: 0.9, end: 1.2 }], segments: [] }) });
    const n = Math.ceil(dur * 2.5); const words = Array.from({ length: n }, (_, i) => ({ word: `${['haan', 'toh', 'report', 'kal', 'tak', 'bhej', 'dunga'][i % 7]}${calls}`, start: (i * dur) / n, end: ((i + 0.8) * dur) / n }));
    return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ text: words.map((w) => w.word).join(' '), words, segments: [] }) });
  }
  const forced = /name="language"\r\n\r\n(\w+)/.exec(body.toString('latin1'))?.[1];
  if (!forced) autoCalls++; // automatic language → Devanagari segments; every 5th detection is wrongly "tamil", as seen on real calls
  const detected = forced ? 'hindi' : autoCalls % 5 === 2 ? 'tamil' : 'hindi';
  const segs = Array.from({ length: Math.max(1, Math.floor(dur / 4)) }, (_, i) => ({ start: i * 4, end: i * 4 + 3.5, text: 'हाँ मैं कल पीआई भेज दूँगा, थोड़ा time दो' }));
  return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ text: segs.map((g) => g.text).join(' '), language: detected, segments: segs }) });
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
await page.selectOption('select.full', 'hi');
for (const n of ['Rahul', 'Priya']) { await page.click('text=+ Add participant'); await page.locator('.spk input[placeholder=Name]').last().fill(n); }
await page.screenshot({ path: `${OUT}/app-setup.png`, fullPage: true });
await page.click('text=● Start recording'); await sleep(3000);
check('Recording screen opens with live controls', /Recording/.test(await text()) && /End meeting/.test(await text()));
await sleep(60000);
const t1 = await text();
check('Live transcript text appears during the meeting', /haan\d|bhej dunga/.test(t1), (t1.match(/(\d+)snippets transcribed/) || [])[0]);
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
// details / diagnostics / fallback
await page.click('.seg button:has-text("Details")'); await sleep(800);
const det = await text();
check('Details tab summarises recording and per-snippet transcription', /speech kept/.test(det) && /words transcribed/.test(det) && /Microphone interrupted/.test(det), (det.match(/Recorded[^·]+·[^·]+·[^·]+·[^\n]*?words transcribed/) || [''])[0]);
check('Dropped Hindi speech recovered by automatic fallback', /\(fallback\)/.test(det) && autoCalls > 0 && chatCalls > 0, `auto ${autoCalls}, romanise ${chatCalls}`);
const callsBefore = calls; page.once('dialog', (d) => d.accept());
await page.click('text=↻ Re-transcribe meeting');
let again = false; for (let i = 0; i < 45 && !again; i++) { await sleep(2000); again = /Ready/.test(await page.textContent('#view .chip')); }
check('Re-transcribe reprocesses the meeting from its audio and returns to Ready', again && calls > callsBefore, `${calls - callsBefore} new Groq calls`);
await page.click('.seg button:has-text("Speakers")'); await sleep(500);
check('Speaker names survive re-transcription', await page.locator('.spk input').evaluateAll((els) => els.some((e) => e.value === 'Rahul')));
await page.click('.seg button:has-text("Transcript")'); await sleep(500);
check('Fallback text appears romanised in the transcript', /haan main kal PI bhej dunga/.test(await text()));
// export
await page.click('.seg button:has-text("Export")'); await sleep(500);
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('button:text-is(".txt")')]);
const txt = require('fs').readFileSync(await dl.path(), 'utf8');
check('TXT export format [HH:MM:SS] Name: text', /^\[\d\d:\d\d:\d\d\] [^:]+: .+/m.test(txt), txt.split('\n')[0]);
const [dj] = await Promise.all([page.waitForEvent('download'), page.click('button:text-is(".json")')]);
const j = JSON.parse(require('fs').readFileSync(await dj.path(), 'utf8'));
check('JSON export has speakers, blocks and diagnostics', j.blocks?.length > 0 && j.speakers?.length > 0 && j.diagnostics?.snippets?.length > 0, `${j.blocks.length} blocks, ${j.diagnostics?.snippets?.length} snippets in diagnostics`);
const [da] = await Promise.all([page.waitForEvent('download'), page.click('text=⬇ Download audio (.wav)')]);
const wav = require('fs').readFileSync(await da.path());
const dataLen = wav.readUInt32LE(40), secs = dataLen / 32000;
check('Download audio gives one valid WAV of all speech', wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 12) === 'WAVE' && wav.readUInt32LE(24) === 16000 && dataLen === wav.length - 44 && secs > 30, `${secs.toFixed(1)} s, ${da.suggestedFilename()}`);
const fulls = []; const onDl = (d) => fulls.push(d); page.on('download', onDl);
await page.click('text=⬇ Download full recording'); await sleep(4000); page.off('download', onDl);
const fullInfo = [];
for (const d of fulls) { const b = require('fs').readFileSync(await d.path()); const dur = await page.evaluate(async (arr) => { const ab = new Uint8Array(arr).buffer; const ctx = new OfflineAudioContext(1, 1, 16000); return (await ctx.decodeAudioData(ab)).duration; }, [...b]); fullInfo.push({ name: d.suggestedFilename(), bytes: b.length, ebml: b.readUInt32BE(0) === 0x1a45dfa3, dur }); }
const recSec = await page.evaluate(async (sid) => { const db = await new Promise((r) => { const q = indexedDB.open('meeting-recorder'); q.onsuccess = () => r(q.result); }); return new Promise((r) => { const q = db.transaction('sessions').objectStore('sessions').get(sid); q.onsuccess = () => r(q.result.recordedMs / 1000); }); }, sid);
const fullSec = fullInfo.reduce((a, x) => a + x.dur, 0);
check('Download full recording gives the whole meeting incl. silences (one part per recording run)', fulls.length === 2 && fullInfo.every((x) => x.ebml && x.dur > 1) && fullSec > secs && Math.abs(fullSec - recSec) < Math.max(10, recSec * 0.15),
  fullInfo.map((x) => `${x.name} ${x.dur.toFixed(1)} s ${(x.bytes / 1024).toFixed(0)} KB`).join(', ') + ` · total ${fullSec.toFixed(1)} s vs recorded ${recSec.toFixed(1)} s, speech ${secs.toFixed(1)} s`);
page.once('dialog', (d) => d.accept());
await page.click('text=Delete raw audio (keep transcript)'); await sleep(1500);
check('Raw audio deleted, transcript kept', /Raw audio deleted/.test(await text()));
await page.click('.seg button:has-text("Transcript")'); await sleep(500);
check('Transcript still present after audio deletion', (await page.locator('.feed .blk').count()) > 0);
await page.goto(BASE + '?mockdiar=1#/'); await sleep(1000);
check('Interrupted-banner cleared once meeting finished', !/Recording was interrupted/.test(await page.textContent('#banner')));
check('Home lists the meeting as Ready with participants', /Quarterly review/.test(await text()) && /Ready/.test(await text()) && /Rahul, Priya/.test(await text()));
await page.screenshot({ path: `${OUT}/app-home.png`, fullPage: true });
// import a recording (language auto, original script)
await page.goto(BASE + '?mockdiar=1#/new'); await sleep(800);
await page.fill('input[placeholder^="Meeting title"]', 'Imported call');
await page.click('label:has-text("Original script")');
await page.setInputFiles('input[type=file]', FIX); 
for (let i = 0; i < 60 && !/#\/m\//.test(page.url()); i++) await sleep(1000);
const iid = page.url().split('/').pop();
let iready = false; for (let i = 0; i < 90 && !iready; i++) { await sleep(2000); iready = /Ready/.test(await page.textContent('#view .chip').catch(() => '')); }
const isess = await page.evaluate(async (sid) => { const db = await new Promise((r) => { const q = indexedDB.open('meeting-recorder'); q.onsuccess = () => r(q.result); }); const get = (st) => new Promise((r) => { const q = db.transaction(st).objectStore(st).getAll(); q.onsuccess = () => r(q.result); });
  const s = (await get('sessions')).find((x) => x.id === sid); const tr = (await get('transcripts')).filter((x) => x.sessionId === sid); const ev = (await get('events')).filter((e) => e.sessionId === sid).map((e) => e.type);
  return { status: s.status, recordedMs: s.recordedMs, speechMs: s.speechMs, lang: s.lockedLanguage, fullParts: s.fullParts, redone: tr.filter((t) => t.redoneAs).length, wrong: tr.filter((t) => t.detected && t.detected !== 'hi').length, n: tr.length, ev }; }, iid);
check('Import a recording → snippets → transcript → Ready', iready && isess.n >= 3 && Math.abs(isess.recordedMs / 1000 - 130.7) < 2, `${isess.n} snippets, ${(isess.recordedMs / 1000).toFixed(1)} s file, ${(isess.speechMs / 1000).toFixed(1)} s speech`);
await page.click('.seg button:has-text("Details")'); await sleep(1000);
const idet = await text();
check('Language auto-detected and locked for the meeting', isess.lang === 'hi' && /Language: Hindi \(detected\)/.test(idet), `locked ${isess.lang} · ` + (idet.match(/Language:.{0,40}/) || [idet.slice(0, 120)])[0]);
check('Snippets mis-detected as another language are redone in the meeting language', isess.wrong === 0 || isess.redone > 0, `${isess.redone} redone, ${isess.wrong} left wrong`);
await page.click('.seg button:has-text("Transcript")'); await sleep(600);
check('Original-script transcript (no romanising)', /[\u0900-\u097F]/.test(await text()));
await page.click('.seg button:has-text("Export")'); await sleep(500);
const [di] = await Promise.all([page.waitForEvent('download'), page.click('text=⬇ Download full recording')]);
check('Imported file kept as the full recording', /Imported_call_full\.wav$/.test(di.suggestedFilename()) && require('fs').statSync(await di.path()).size === require('fs').statSync(FIX).size, di.suggestedFilename());
check('No uncaught page errors', errs.length === 0, errs.slice(0, 3).join(' | '));
console.log(`Groq calls: ${calls}\n${results.filter(Boolean).length}/${results.length} checks passed`);
await browser.close(); process.exit(results.every(Boolean) ? 0 : 1);
