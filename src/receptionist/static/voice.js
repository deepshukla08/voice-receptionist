// Speech out. Natural voice (Kokoro in a worker) when it has loaded; the best system voice until then or if it
// cannot load. speak() resolves when the text has been said or cancel() was called (barge-in).
import { splitSentences, speechChunks, scoreVoice, ALL_FILLERS } from './voice-core.js';

const VOICES = { agent: { kokoro: 'af_heart', rate: 1.0 }, caller: { kokoro: 'am_michael', rate: 1.0 } };
const PAUSE = 0.22; // seconds of silence between sentences (system voice)

export class Voice {
  constructor(onChange = () => {}) {
    this.onChange = onChange;   // ({engine, pct, error}) for the status chip
    this.engine = 'speechSynthesis' in window ? 'system' : 'none';
    this.pct = 0;
    this.ctx = null; this.analyser = null; this.levels = null;
    this.device = null; this.worker = null; this.pending = new Map(); this.seq = 0;
    this.cache = new Map();     // "voice|text" -> AudioBuffer (fillers, pre-made)
    this.sources = new Set(); this.token = 0; this.sysVoice = null;
    this.saying = '';           // text currently being spoken (used to ignore echo)
    if (this.engine === 'system') {
      const pick = () => {
        const best = speechSynthesis.getVoices().map((v) => [scoreVoice(v), v]).filter(([s]) => s >= 0)
          .sort((a, b) => b[0] - a[0])[0];
        this.sysVoice = best ? best[1] : null;
      };
      pick();
      speechSynthesis.addEventListener?.('voiceschanged', pick);
    }
  }

  /** Must be called from a click (browsers only allow audio after a user gesture). */
  unlock() {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.connect(this.ctx.destination);
      this.levels = new Uint8Array(this.analyser.fftSize);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
  }

  loadNatural() {
    if (this.worker || !window.Worker) return;
    try {
      this.worker = new Worker(new URL('./tts-worker.js', import.meta.url), { type: 'module' });
    } catch (_) { return; }
    this.onChange({ engine: this.engine, loading: true, pct: 0 });
    this.worker.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === 'progress') { this.pct = m.pct; this.onChange({ engine: this.engine, loading: true, pct: m.pct }); }
      else if (m.type === 'ready') { this.engine = 'natural'; this.device = m.device; this.onChange({ engine: 'natural', device: m.device }); this.prewarm(); }
      else if (m.type === 'audio') { this.pending.get(m.id)?.resolve(m); this.pending.delete(m.id); }
      else if (m.type === 'error') {
        if (m.id != null) { this.pending.get(m.id)?.reject(new Error(m.message)); this.pending.delete(m.id); }
        else this.workerFailed(m.message);
      }
    };
    this.worker.onerror = () => this.workerFailed('natural voice stopped working');
    this.worker.postMessage({ type: 'load' });
  }

  /** The worker died or could not load: settle everything waiting on it and fall back to the system voice. */
  workerFailed(message) {
    const w = this.worker;
    this.worker = null;
    try { w?.terminate(); } catch (_) {}
    for (const p of this.pending.values()) p.reject(new Error(message));
    this.pending.clear();
    this.cache.clear();
    if (this.engine === 'natural') this.engine = 'speechSynthesis' in window ? 'system' : 'none';
    this.onChange({ engine: this.engine, error: message });
  }

  /** Fillers are said before the server answers, so make them instant. */
  async prewarm() {
    for (const f of ALL_FILLERS) {
      try { await this.buffer(f, 'agent'); } catch (_) { return; }
    }
  }

  /** Start making the audio for `text` now (e.g. the greeting while the phone rings). */
  prepare(text, who = 'agent') {
    if (this.engine !== 'natural' || !this.worker) return;
    for (const c of this.chunks(text)) this.buffer(c.text, who, true);
  }

  buffer(text, who, keep = false) {
    const key = who + '|' + text;
    if (this.cache.has(key)) return this.cache.get(key);
    const filler = ALL_FILLERS.includes(text);
    const id = ++this.seq;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject })).then((m) => {
      if (!this.ctx) this.unlock();
      const b = this.ctx.createBuffer(1, m.audio.length, m.sr);
      b.copyToChannel(m.audio, 0);
      return b;
    });
    this.worker.postMessage({ type: 'gen', id, text, voice: VOICES[who].kokoro, speed: VOICES[who].rate, keep: keep || filler });
    if (keep || filler) {
      this.cache.set(key, p);
      p.catch(() => this.cache.delete(key));
      if (!filler) p.finally(() => setTimeout(() => this.cache.delete(key), 30000));
    }
    return p;
  }

  /** Output level 0..1 for the orb animation. */
  level() {
    if (this.engine !== 'natural' || !this.analyser || !this.sources.size) return this.sysSpeaking ? 0.35 : 0;
    this.analyser.getByteTimeDomainData(this.levels);
    let sum = 0;
    for (const v of this.levels) { const x = (v - 128) / 128; sum += x * x; }
    return Math.min(1, Math.sqrt(sum / this.levels.length) * 4);
  }

  /** Raw output level (RMS, 0..1) of the natural voice right now; 0 when silent or on the system voice. */
  outRms() {
    if (this.engine !== 'natural' || !this.analyser || !this.sources.size) return 0;
    this.analyser.getByteTimeDomainData(this.levels);
    let sum = 0;
    for (const v of this.levels) { const x = (v - 128) / 128; sum += x * x; }
    return Math.sqrt(sum / this.levels.length);
  }

  get speaking() { return this.sources.size > 0 || !!this.sysSpeaking; }

  cancel() {
    this.token++;
    if (this.worker) this.worker.postMessage({ type: 'drop', upTo: this.seq });
    for (const s of this.sources) { try { s.stop(); } catch (_) {} }
    this.sources.clear();
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    this.sysSpeaking = false;
    this.saying = '';
  }

  async speak(text, who = 'agent') {
    const token = ++this.token;
    this.saying = text;
    try {
      if (this.engine === 'natural' && this.worker) await this.speakNatural(text, who, token);
      else if (this.engine !== 'none') await this.speakSystem(text, who, token);
    } catch (_) {
      if (token === this.token) await this.speakSystem(text, who, token); // model hiccup: still say it
    }
    if (token === this.token) this.saying = '';
    return token === this.token; // false = interrupted
  }

  /** On the GPU whole sentences are fast enough; on CPU shorter pieces keep the gaps between them small. */
  chunks(text) {
    return this.device === 'webgpu' ? splitSentences(text).map((t) => ({ text: t, pause: PAUSE })) : speechChunks(text);
  }

  async speakNatural(text, who, token) {
    // ask for every piece now (the worker makes them in order) and play each as soon as it is ready
    const parts = this.chunks(text);
    const clips = parts.map((c) => this.buffer(c.text, who));
    clips.forEach((c) => c.catch(() => {})); // a dropped clip must not surface as an unhandled rejection
    for (let i = 0; i < clips.length; i++) {
      // never wait forever on one clip (a stuck model): the caller falls back to the system voice
      const buf = await Promise.race([clips[i], new Promise((_, no) => setTimeout(() => no(new Error('clip timeout')), 15000))]);
      if (token !== this.token) return;
      await this.play(buf, token);
      if (token !== this.token) return;
      if (i < clips.length - 1) await new Promise((r) => setTimeout(r, parts[i].pause * 1000));
    }
  }

  play(buf, token) {
    return new Promise((done) => {
      if (token !== this.token) return done();
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.analyser);
      src.onended = () => { this.sources.delete(src); done(); };
      this.sources.add(src);
      src.start();
    });
  }

  speakSystem(text, who, token) {
    if (!('speechSynthesis' in window)) return Promise.resolve();
    const parts = splitSentences(text);
    return parts.reduce((prev, part) => prev.then(() => new Promise((done) => {
      if (token !== this.token) return done();
      const u = new SpeechSynthesisUtterance(part);
      if (this.sysVoice) u.voice = this.sysVoice;
      u.lang = this.sysVoice?.lang || 'en-GB';
      u.rate = who === 'caller' ? 1.04 : 1.0;
      u.pitch = 1;
      // some browsers never fire 'end' (no voice installed): never wait longer than the text could take to say
      const t = setTimeout(fin, Math.min(15000, 1500 + part.length * 85));
      function fin() { clearTimeout(t); setTimeout(done, PAUSE * 1000); }
      u.onstart = () => { this.sysSpeaking = true; };
      u.onend = u.onerror = () => { this.sysSpeaking = false; fin(); };
      speechSynthesis.speak(u);
    })), Promise.resolve());
  }

  /** Two-tone UK-style ring, then a soft click when the line connects. Resolves after `rings` rings. */
  async ring(rings = 1) {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const tone = (t0, dur) => {
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(0.08, t0 + 0.02);
      g.gain.setValueAtTime(0.08, t0 + dur - 0.03);
      g.gain.linearRampToValueAtTime(0, t0 + dur);
      g.connect(ctx.destination);
      for (const f of [400, 450]) {
        const o = ctx.createOscillator();
        o.frequency.value = f; o.connect(g); o.start(t0); o.stop(t0 + dur);
      }
    };
    let t = ctx.currentTime + 0.05;
    for (let i = 0; i < rings; i++) { tone(t, 0.4); tone(t + 0.6, 0.4); t += 2.0; }
    await new Promise((r) => setTimeout(r, (t - ctx.currentTime - 0.6) * 1000));
  }

  blip(freq = 880, dur = 0.09, vol = 0.05) {
    if (!this.ctx) return;
    const ctx = this.ctx, t = ctx.currentTime + 0.01;
    const g = ctx.createGain(), o = ctx.createOscillator();
    o.type = 'sine'; o.frequency.setValueAtTime(freq, t); o.frequency.exponentialRampToValueAtTime(freq * 1.5, t + dur);
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(ctx.destination); o.start(t); o.stop(t + dur);
  }
}
