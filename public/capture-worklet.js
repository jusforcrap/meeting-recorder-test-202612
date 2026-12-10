// AudioWorklet: emits 512-sample mono frames at 16 kHz to a MessagePort (worker), plus a level meter to the node port.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.out = null; this.buf = new Float32Array(512); this.n = 0; this.frames = 0;
    this.ratio = sampleRate / 16000; this.pos = 0; this.paused = false; this.levelAcc = 0; this.levelN = 0;
    this.port.onmessage = (e) => {
      if (e.data.port) this.out = e.data.port;
      if ('paused' in e.data) this.paused = e.data.paused;
    };
  }
  push(x) {
    this.buf[this.n++] = x; this.levelAcc += x * x; this.levelN++;
    if (this.n === 512) {
      if (this.out) this.out.postMessage({ frame: this.buf, idx: this.frames++, t: currentTime }, [this.buf.buffer]);
      this.buf = new Float32Array(512); this.n = 0;
      if (this.frames % 8 === 0) { this.port.postMessage({ level: Math.sqrt(this.levelAcc / this.levelN), frames: this.frames }); this.levelAcc = 0; this.levelN = 0; }
    }
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch || this.paused) return true;
    if (this.ratio === 1) { for (let i = 0; i < ch.length; i++) this.push(ch[i]); }
    else { // simple linear resampler for contexts that refused 16 kHz
      while (this.pos < ch.length - 1) { const i = Math.floor(this.pos), f = this.pos - i; this.push(ch[i] * (1 - f) + ch[i + 1] * f); this.pos += this.ratio; }
      this.pos -= ch.length;
    }
    return true;
  }
}
registerProcessor('capture-processor', CaptureProcessor);
