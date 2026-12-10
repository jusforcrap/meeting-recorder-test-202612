// Pure, streaming snippet segmenter driven by per-frame VAD probabilities.
// Works only with frame indices; the caller owns the audio.
// PRD 3.1: pre-roll, pause split after min length, hard max cap, silence omission.

export const DEFAULT_SEG_CONFIG = {
  frameMs: 32,            // 512 samples @ 16 kHz
  posThreshold: 0.5,      // prob >= this => speech
  negThreshold: 0.35,     // prob <  this => silence (hysteresis between)
  prerollMs: 500,         // audio kept before speech onset
  pauseSplitMs: 1500,     // pause that splits a snippet once minSnippetMs reached
  minSnippetMs: 10000,
  maxSnippetMs: 45000,    // hard cap
  discardSilenceMs: 4000, // silence this long always ends the snippet (silence is dropped)
  tailKeepMs: 300,        // silence kept after the last speech frame
  minSpeechMs: 600,       // snippets with less detected speech than this are discarded (VAD blips)
  forceSplitSearchMs: 2000, // on hard cap, cut at the least-speechy frame in this trailing window
};

export class Segmenter {
  constructor(config = {}) {
    this.c = { ...DEFAULT_SEG_CONFIG, ...config };
    const f = (ms) => Math.max(1, Math.round(ms / this.c.frameMs));
    this.n = {
      preroll: Math.round(this.c.prerollMs / this.c.frameMs),
      pause: f(this.c.pauseSplitMs), min: f(this.c.minSnippetMs), max: f(this.c.maxSnippetMs),
      discard: f(this.c.discardSilenceMs), tail: Math.round(this.c.tailKeepMs / this.c.frameMs),
      minSpeech: f(this.c.minSpeechMs), search: f(this.c.forceSplitSearchMs),
    };
    this.reset();
  }
  reset() {
    this.open = null;          // { start, lastSpeech, speechFrames }
    this.speaking = false;
    this.silenceRun = 0;
    this.probs = [];           // probs of frames in the open snippet (for force split)
    this.lastFrame = -1;
    this.minStart = 0;         // never reach back before this frame (e.g. after a pause/gap)
  }
  /** Mark a discontinuity (pause / interruption): closes any open snippet. */
  flush(frame = this.lastFrame + 1) {
    const ev = [];
    if (this.open) this._close(frame, 'flush', ev);
    this.speaking = false; this.silenceRun = 0; this.minStart = frame;
    return ev;
  }
  /**
   * Feed one frame. Returns array of events:
   *  {type:'open', start}                     snippet opens at frame `start` (pre-roll included)
   *  {type:'close', start, end, reason, keep} end exclusive; keep=false => discard (too little speech)
   */
  push(frame, prob) {
    const ev = [];
    this.lastFrame = frame;
    if (prob >= this.c.posThreshold) this.speaking = true;
    else if (prob < this.c.negThreshold) this.speaking = false;
    const isSpeech = this.speaking;

    if (!this.open) {
      if (isSpeech) {
        const start = Math.max(this.minStart, frame - this.n.preroll);
        this.open = { start, lastSpeech: frame, speechFrames: 1 };
        this.probs = [];
        for (let i = start; i < frame; i++) this.probs.push(0);
        this.probs.push(prob);
        this.silenceRun = 0;
        ev.push({ type: 'open', start });
      }
      return ev;
    }
    const o = this.open;
    this.probs.push(prob);
    if (isSpeech) { o.lastSpeech = frame; o.speechFrames++; this.silenceRun = 0; }
    else this.silenceRun++;
    const len = frame + 1 - o.start;

    if (this.silenceRun >= this.n.discard) {
      this._close(Math.min(frame + 1, o.lastSpeech + 1 + this.n.tail), 'silence', ev);
    } else if (this.silenceRun >= this.n.pause && len - this.silenceRun >= this.n.min) {
      this._close(Math.min(frame + 1, o.lastSpeech + 1 + this.n.tail), 'pause', ev);
    } else if (len >= this.n.max) {
      // cut at least-speechy frame in trailing search window
      const from = Math.max(1, this.probs.length - this.n.search);
      let best = this.probs.length, bestP = Infinity;
      for (let i = from; i < this.probs.length; i++) if (this.probs[i] < bestP) { bestP = this.probs[i]; best = i; }
      const cut = o.start + best;
      const tailProbs = this.probs.slice(best);
      this._close(cut, 'maxlen', ev);
      if (isSpeech || tailProbs.some((p) => p >= this.c.posThreshold)) {
        // continue immediately with a new snippet from the cut point (no pre-roll overlap: audio is contiguous)
        this.open = { start: cut, lastSpeech: frame, speechFrames: tailProbs.filter((p) => p >= this.c.posThreshold).length || 1 };
        this.probs = tailProbs;
        ev.push({ type: 'open', start: cut, continuation: true });
      }
    }
    return ev;
  }
  _close(end, reason, ev) {
    const o = this.open;
    const keep = o.speechFrames >= this.n.minSpeech;
    ev.push({ type: 'close', start: o.start, end, reason, keep, speechFrames: o.speechFrames });
    this.open = null; this.probs = []; this.silenceRun = 0;
    this.minStart = end; // next pre-roll may not overlap the previous snippet
  }
}
