"""
T4 cloud fallback: whisperX (Whisper large-v3 + word alignment + pyannote speaker diarization) on a Modal GPU.
Only needed if T3 shows on-phone speaker detection is too slow/hot.

Cost: Modal's free monthly credits. A 6 h meeting (~4 h speech) is roughly 10-20 GPU-minutes on an A10G.
Check current Modal pricing/credits before relying on this.

Setup (one time, from a laptop or Colab):
  pip install modal && modal setup
  # free HF token with access to pyannote/speaker-diarization-3.1 and pyannote/segmentation-3.0
  # (accept the model terms on their Hugging Face pages first)
  modal secret create huggingface HF_TOKEN=hf_xxx
  modal deploy cloud/modal_whisperx.py
Paste the printed https://...modal.run URL into the test kit's Settings → Cloud fallback.

NOTE: written for this test kit but not executed in the build environment (no Modal account there).
"""
import modal

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install("whisperx==3.4.2", "fastapi[standard]", "python-multipart")
)
app = modal.App("meeting-recorder-p0-whisperx", image=image)
cache = modal.Volume.from_name("p0-model-cache", create_if_missing=True)


@app.cls(gpu="A10G", timeout=3600, scaledown_window=120,
         secrets=[modal.Secret.from_name("huggingface")], volumes={"/cache": cache})
class WhisperX:
    @modal.enter()
    def load(self):
        import os, whisperx
        os.environ["HF_HOME"] = "/cache/hf"
        self.whisperx = whisperx
        self.model = whisperx.load_model("large-v3", "cuda", compute_type="float16", download_root="/cache/whisper")
        self.diarize = whisperx.diarize.DiarizationPipeline(use_auth_token=os.environ["HF_TOKEN"], device="cuda")
        self.align_cache = {}

    @modal.fastapi_endpoint(method="POST")
    async def transcribe(self, request: "fastapi.Request"):  # noqa: F821
        import time, tempfile
        form = await request.form()
        upload = form["file"]
        language = form.get("language") or None
        min_spk = form.get("min_speakers"); max_spk = form.get("max_speakers")
        with tempfile.NamedTemporaryFile(suffix=".wav") as f:
            f.write(await upload.read()); f.flush()
            t0 = time.time()
            audio = self.whisperx.load_audio(f.name)
            result = self.model.transcribe(audio, batch_size=16, language=language)
            t1 = time.time()
            lang = result.get("language", language or "hi")
            if lang not in self.align_cache:
                self.align_cache[lang] = self.whisperx.load_align_model(language_code=lang, device="cuda")
            am, meta = self.align_cache[lang]
            result = self.whisperx.align(result["segments"], am, meta, audio, "cuda")
            t2 = time.time()
            dz = self.diarize(audio, min_speakers=int(min_spk) if min_spk else None, max_speakers=int(max_spk) if max_spk else None)
            result = self.whisperx.assign_word_speakers(dz, result)
            t3 = time.time()
        segs = [{"start": s["start"], "end": s["end"], "speaker": s.get("speaker"), "text": s["text"].strip()} for s in result["segments"]]
        return {"language": lang, "segments": segs,
                "timing": {"asr_s": round(t1 - t0, 1), "align_s": round(t2 - t1, 1), "diarize_s": round(t3 - t2, 1), "audio_s": round(len(audio) / 16000, 1)}}
