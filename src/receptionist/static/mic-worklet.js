// Mic -> 16 kHz mono 16-bit PCM in 40 ms chunks for the Live API. Runs on the audio thread.
// Downsampling averages the input samples that fall in each output sample (a simple low-pass), which is enough for speech.
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;            // fractional read position into the incoming stream, relative to the current block
    this.acc = 0; this.n = 0;
    this.out = new Int16Array(640);
    this.len = 0;
    this.peak = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const s = ch[i];
      this.acc += s; this.n++;
      const a = s < 0 ? -s : s;
      if (a > this.peak) this.peak = a;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        let v = this.acc / this.n;
        this.acc = 0; this.n = 0;
        v = v > 1 ? 1 : v < -1 ? -1 : v;
        this.out[this.len++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (this.len === this.out.length) {
          this.port.postMessage({ pcm: this.out.buffer, peak: this.peak }, [this.out.buffer]);
          this.out = new Int16Array(640);
          this.len = 0;
          this.peak = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('mic-16k', MicProcessor);
