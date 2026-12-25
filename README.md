# Meeting Recorder (v1)

**Live app:** https://jusforcrap.github.io/meeting-recorder-test-202612/ (Phase 0 test kit: `/testkit/`)

A PWA for Android Chrome that records long in-person meetings, removes silence, transcribes any language (built for Hinglish and other Indian languages) through Groq's free Whisper tier, and labels speakers on the phone. Built from the PRD v1 and the Phase 0 results.

## Using it
1. Open the link in Chrome on Android → ⋮ → **Add to Home screen** (install it: it keeps storage safer and behaves better in the background).
2. **Settings** → paste a free Groq API key (console.groq.com). Stored only on the phone.
3. **+ New meeting** → optional title and participants (the count helps speaker detection), an optional 8 s **voice sample** per person (reused in later meetings), the **language spoken** (Auto-detect by default, any Whisper language) and a **transcript style**:
   - **Romanised** (default): the language in Latin letters. Hindi uses Whisper's English mode with a Hinglish prompt; other languages are transcribed natively and converted by a Groq LLM (whichever chat model Groq currently offers, Qwen preferred).
   - **Original script** (+ English words): Whisper large-v3 in the meeting's language
   - **Translated to English**: Whisper translate (works from any language)

   With Auto-detect, each meeting locks to the language most of its speech is detected as (≥ 30 s of non-English speech, ≥ 60 % share). Snippets detected as another non-English language are redone in that language. English is never forced. **⬆ Import a recording** runs an existing audio file (call recording, voice note) through the same pipeline.
4. **Start recording.** You can lock the screen. Live counters show elapsed time, speech captured, snippets transcribed and queued, with text appearing as snippets are transcribed. Speaker labels are provisional during the meeting.
5. **End meeting.** Remaining snippets are processed and speakers are finalised (keep the app open until the meeting shows **Ready**).
6. **Speakers** tab: play a clip per speaker, type names (every line updates), merge duplicates. Tap a name on any line to reassign it.
7. **Export** tab: .txt (`[10:14:22] Rahul: …`), .md, .json, copy, share. "Delete raw audio" keeps the transcript and speaker clips.

## How it works
| Stage | Where | What |
|---|---|---|
| Capture | phone | AudioWorklet at 16 kHz → Silero VAD → snippets of 10–45 s split at 1.5 s pauses, 0.5 s pre-roll, silence over 4 s dropped |
| Storage | phone | WAV per snippet in OPFS (flushed every ~3 s, recovered after crashes) + metadata in IndexedDB |
| Transcription | Groq free tier | each snippet uploaded as soon as it is saved, in order, with retry for offline, 429 and errors |
| Speakers | phone | pyannote-segmentation-3.0 + WeSpeaker ResNet34 per snippet (transformers.js/WASM); the session is clustered with the participant count, short fragments are folded in, and IDs stay stable across rebuilds |
| Assembly | phone | words → speaker turns → blocks, with manual reassignments, merges and renames applied |

**Resilience:** if a call mutes the mic or the mic is lost, the active snippet is closed and recording resumes automatically (the mic is re-acquired). If the app or phone dies, everything up to the crash is kept; the meeting shows as *Interrupted* with **Resume recording** / **Finish meeting**. Processing restarts automatically whenever the app is open.

**Known limits (v1):** the app must stay open (screen can be locked; don't swipe it away). If Android kills it, recording stops until you reopen it. Speaker detection downloads about 30 MB of models once, and transcription needs internet (queued offline). Overlapping speech goes to the dominant speaker.

## Development
```bash
npm install
npm run dev                 # local dev server
npm test                    # 31 unit/integration tests
npm run build && npx vite preview --port 4173 &
node scripts/e2e-app.mjs    # app: 23 browser checks (fake mic, mocked Groq, mock speaker models via ?mockdiar=1)
node scripts/e2e.mjs        # test kit: 13 checks
```
Deploy: `npm run build`, then publish `dist/` to the `gh-pages` branch.

Code: `app/` (views, recording controller, recorder + pipeline workers, assembly), `src/lib/` (shared segmenter, VAD/WAV, clustering, metrics, Groq client), `src/tabs/` + `testkit/` (Phase 0 test kit), `cloud/` (Modal whisperX fallback).

---

# Phase 0 Test Kit (at /testkit/)

A small web app (PWA) that answers the go/no-go questions in the implementation plan **on your real phone** before the product is built. Each tab is one test and ends with a PASS/FAIL table and a JSON export.

| Tab | Answers | PRD |
|---|---|---|
| **T0 Device** | Does this phone's browser have every API we need (mic at 16 kHz, AudioWorklet, OPFS crash-safe storage, persistent storage, WASM SIMD/threads, battery API)? | §2 |
| **T1 6-hour soak** | Can a PWA record for 6 h with the screen locked? Measures gaps, coverage, VAD cost, battery/hour, storage. Snippets are 10–45 s with 0.5 s pre-roll and silence removed. Covers interruptions (phone call) and crash recovery. Optionally uploads to Groq during the meeting with retry/429 handling. | §3.1, §3.3, §4.1, §4.2 |
| **T2 Hinglish ASR** | Which free Groq Whisper mode is most accurate for your Hinglish (WER/CER against your reference), including Romanised output and English translation? Also checks CORS, RTF and a rate-limit probe. | §3.3 |
| **T3 Speakers** | Can speaker detection run on the phone? Measures speed (RTF), sustained load (thermal throttling, battery), accuracy (DER) and voice-sample naming. Also builds a full speaker-labelled transcript with rename/reassign and .txt/.md/.json export. | §3.2, §3.4, §4.2 |
| **T4 Cloud fallback** | Only if T3 fails: same audio through whisperX on a Modal GPU (free credits). Measures turnaround and DER. | plan §"cloud fallback" |

## 1. Put it on the phone (needs HTTPS for the microphone)

```bash
npm install
npm run build        # → dist/  (static files, ~30 MB incl. the WASM runtime)
```
Host `dist/` on any free static HTTPS host, for example:
- **Netlify Drop**: drag the `dist` folder onto https://app.netlify.com/drop
- **Cloudflare Pages** / **GitHub Pages**: upload `dist/` as the site root.

Open the URL in **Chrome on Android**. Then use **⋮ → Add to Home screen / Install app**, and repeat T1 both in a browser tab and as the installed app. Background behaviour can differ between the two.

Local development: `npm run dev` (desktop browsers allow the mic on http://localhost).

## 2. Run the tests in this order

1. **Settings**: paste a free Groq API key (console.groq.com). It stays on the phone.
2. **T0** on every test phone. All "required" rows must PASS.
3. **T2** with a 10–30 min real Hinglish recording and a hand-corrected transcript of it. Pick the best mode; it becomes the default in Settings.
4. **T3** on the same recording with 3–6 known speakers, plus reference turns (`start end name`, one per line). Do "Run once", tune the threshold slider, then run "Sustained load test" for 20–30 min **unplugged**. Try "Record 8 s" voice samples and "Build full transcript".
5. **T1 full soak**: unplugged, screen locked, phone on a table in a real (or simulated) meeting for **6 h**. Variations worth one run each:
   - with "Upload snippets to Groq" on, and airplane mode for ~20 min in the middle;
   - receive a phone call mid-session (interruption handling);
   - swipe the browser away mid-session and reopen it (crash recovery);
   - phones from aggressive-battery brands (Xiaomi/Redmi, Samsung, Oppo/Vivo/Realme).
6. **T4** only if T3 fails its speed, heat or battery rows.

Export JSON from every report. Those files make the go/no-go decision.

## 3. Decision gates

| If… | Then… |
|---|---|
| T1 shows gaps > 5 s, coverage < 99.5% or heartbeat stalls when the screen is locked | The PWA can't be the primary target. Build the Capacitor Android shell with a foreground service (the PRD's allowed fallback). |
| T1 battery > 6.5 %/h on battery | Investigate (try disabling live upload, check other apps); otherwise APK track |
| T2 best mode WER > 25 % | Re-test with a better prompt; else evaluate Hinglish-tuned models (e.g. Oriserve Whisper-Hindi2Hinglish) on the cloud path |
| T3 RTF > 0.25, sustained slowdown > 1.5× or battery > 15 %/h | Move speaker detection to the cloud (T4) |
| T3 DER > 20 % | Tune threshold/min-speech; compare with T4 (pyannote 3.1); decide on-phone vs cloud |

## 4. Automated tests (already passing in the build environment)

```bash
npm test                           # 24 unit + integration tests (segmenter, metrics, clustering, chunker, assembly, real Silero VAD on test audio)
test/fixtures/make-audio.sh        # regenerates the synthetic Hinglish test meeting (needs espeak-ng + ffmpeg)
npm run build && npx vite preview --port 4173 &  node scripts/e2e.mjs   # headless Chromium, fake mic, mocked Groq: 13 checks
```
Not covered by the automated tests: real Groq responses (needs your key), the Hugging Face speaker models (blocked in the build sandbox; they download on the phone), the Modal script, and real phone background, battery and heat behaviour. Those are exactly what the manual runs above measure.

## Layout
```
src/lib/       segmenter (VAD → snippets), wav, metrics (WER/CER/DER), cluster, powerset, chunker, assemble/export, groq client, db
src/workers/   recorder.worker (VAD + OPFS writer + heartbeats + upload queue), diarize.worker (pyannote + WeSpeaker via transformers.js)
src/tabs/      one file per test tab
public/        capture AudioWorklet, service worker, Silero model, ONNX Runtime WASM
cloud/         modal_whisperx.py
```
