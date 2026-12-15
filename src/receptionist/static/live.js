// One AI voice call over the Gemini Live API (WebSocket), straight from the browser.
//
// The server gives us a one-use token and the "setup" (instructions, tools, voice). We stream the mic as 16 kHz PCM;
// Gemini streams 24 kHz PCM back. Gemini listens all the time and decides when the caller has finished or has started
// talking over it ("interrupted"): then we drop everything still queued to play, mid-word, like a person stopping.
// Tool calls are passed to the page, which runs them on our server and hands the result back.
//
// Events (EventTarget): state {state: connecting|listening|speaking|thinking|ended}, caller {turn, text, done},
// agent {turn, text, done, cut}, tool {id, name, args}, level {mic, out}, log {msg}, end {reason, error}.
// Transcripts come in pieces and in no guaranteed order, so each event carries its turn number: the page keeps one
// bubble per turn and replaces its text. An agent turn lasts until the caller has said something (or interrupts).

const b64 = {
  enc(buf) {
    const u = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return btoa(s);
  },
  dec(str) {
    const s = atob(str);
    const u = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
    return u.buffer;
  },
};

export class LiveCall extends EventTarget {
  // outCtx / micCtx: AudioContexts the page created inside the click handler (Safari only lets audio start from
  // a user gesture, and the gesture has expired by the time the mic permission and the token have arrived)
  constructor({ wsUrl, token, setup, greet, outCtx, micCtx }) {
    super();
    this.wsUrl = wsUrl; this.token = token; this.setup = setup; this.greet = greet;
    this.out = outCtx; this.mic = micCtx;
    this.cancelled = new Set();     // tool calls Gemini withdrew (the caller interrupted while they ran)
    this.dropAgentText = false;     // after an interruption: ignore late transcript of the words that were never played
    this.cutTurn = false;
    this.turnDone = true;           // Gemini finished its current turn (turnComplete)
    this.agentOpen = false;         // her current bubble is still being spoken
    this.state = 'connecting';
    this.muted = false;
    this.sources = new Set();
    this.nextAt = 0;
    this.callerText = ''; this.agentText = '';
    this.callerTurn = 0; this.agentTurn = 0;
    this.ended = false;
    this.ready = false;
    this.pendingTools = 0;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  log(msg) { this.emit('log', { msg }); }

  setState(s) {
    if (this.state === s || this.ended) return;
    this.state = s;
    this.emit('state', { state: s });
  }

  // ---------------------------------------------------------------- start
  async start(stream) {
    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    const st = track && track.getSettings ? track.getSettings() : {};
    this.log(`mic: echoCancellation=${st.echoCancellation} noiseSuppression=${st.noiseSuppression} rate=${st.sampleRate}`);

    this.out = this.out || new AudioContext({ sampleRate: 24000 });
    this.outGain = this.out.createGain();
    this.outAn = this.out.createAnalyser(); this.outAn.fftSize = 512;
    this.outGain.connect(this.outAn); this.outAn.connect(this.out.destination);

    this.mic = this.mic || new AudioContext();
    await this.mic.audioWorklet.addModule('/static/mic-worklet.js');
    this.micSrc = this.mic.createMediaStreamSource(stream);
    this.micNode = new AudioWorkletNode(this.mic, 'mic-16k');
    this.micPeak = 0;
    this.micNode.port.onmessage = (e) => {
      this.micPeak = e.data.peak;
      if (!this.ready || this.muted || this.ended || !this.ws || this.ws.readyState !== 1) return;
      this.ws.send(JSON.stringify({ realtimeInput: { audio: { data: b64.enc(e.data.pcm), mimeType: 'audio/pcm;rate=16000' } } }));
    };
    this.micSrc.connect(this.micNode);
    // the worklet must be pulled by the graph to run; a zero gain keeps the mic out of the speakers
    this.sink = this.mic.createGain(); this.sink.gain.value = 0;
    this.micNode.connect(this.sink); this.sink.connect(this.mic.destination);
    await Promise.all([this.out.resume(), this.mic.resume()]);

    this.levelTimer = setInterval(() => this.emit('level', { mic: this.muted ? 0 : this.micPeak, out: this.outLevel() }), 60);
    this.connect();
  }

  connect() {
    const ws = new WebSocket(`${this.wsUrl}?access_token=${encodeURIComponent(this.token)}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    const dec = new TextDecoder();
    ws.onopen = () => { this.log('socket open'); ws.send(JSON.stringify({ setup: this.setup })); };
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(typeof e.data === 'string' ? e.data : dec.decode(e.data)); } catch (_) { return; }
      this.onMessage(msg);
    };
    ws.onerror = () => this.log('socket error');
    ws.onclose = (e) => {
      this.log(`socket closed ${e.code} ${e.reason || ''}`);
      if (!this.ended) {
        const err = e.code !== 1000 ? (e.reason || `connection closed (${e.code})`) : '';
        this.finish(err ? 'error' : 'closed', err);
      }
    };
  }

  // ---------------------------------------------------------------- from Gemini
  onMessage(m) {
    if (m.setupComplete) {
      this.ready = true;
      this.log('setup complete');
      this.setState('thinking');
      this.ws.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text: this.greet }] }], turnComplete: true } }));
      return;
    }
    if (m.toolCall) {
      this.closeCaller();
      if (!this.sources.size) this.setState('thinking');   // she may still be saying "let me check"
      for (const fc of m.toolCall.functionCalls || []) {
        this.pendingTools++;
        this.log(`tool ${fc.name} ${JSON.stringify(fc.args || {})}`);
        this.emit('tool', { id: fc.id, name: fc.name, args: fc.args || {} });
      }
      return;
    }
    if (m.toolCallCancellation) {
      for (const id of m.toolCallCancellation.ids || []) this.cancelled.add(id);
      this.log('tool cancelled ' + JSON.stringify(m.toolCallCancellation.ids));
      return;
    }
    if (m.goAway) { this.log('goAway ' + m.goAway.timeLeft); return; }
    const sc = m.serverContent;
    if (!sc) return;
    if (sc.inputTranscription && sc.inputTranscription.text) {
      // the transcript of what the caller said often arrives after she has started answering: words that arrive
      // early in her answer belong to the caller's previous turn, so their bubble goes above hers
      const late = this.state === 'speaking' && !this.callerText && performance.now() - this.agentStartedAt < 2500;
      if (late && this.lateFor !== this.agentTurn) { this.lateFor = this.agentTurn; this.lateCaller = true; }
      this.callerText += sc.inputTranscription.text;
      this.emit('caller', { turn: this.callerTurn, text: this.callerText.trim(), done: false, before: this.lateCaller ? this.agentTurn : null });
      if (this.state !== 'speaking') this.setState('listening');
    }
    if (sc.interrupted) {
      this.log('interrupted');
      this.stopPlayback();
      this.closeAgent(true);
      this.agentText = ''; this.agentTurn++;
      this.dropAgentText = true; this.cutTurn = true;
      this.setState('listening');
    }
    if (sc.modelTurn && sc.modelTurn.parts) {
      for (const p of sc.modelTurn.parts) {
        if (p.inlineData && p.inlineData.data) {
          if (this.state !== 'speaking') this.closeCaller();
          this.startAgentTurn();
          this.dropAgentText = false; this.cutTurn = false; this.turnDone = false;
          this.play(p.inlineData.data);
        }
      }
    }
    if (sc.outputTranscription && sc.outputTranscription.text && !this.dropAgentText) {
      if (this.state !== 'speaking') this.closeCaller();
      this.startAgentTurn();
      const piece = sc.outputTranscription.text;
      // her speech before and after a tool call is one bubble: keep a space between the two parts
      if (this.agentText && !/\s$/.test(this.agentText) && !/^\s/.test(piece)) this.agentText += ' ';
      this.agentText += piece;
      this.emit('agent', { turn: this.agentTurn, text: this.agentText.trim(), done: false });
    }
    if (sc.turnComplete) {
      this.turnDone = true;
      this.agentOpen = false;
      this.closeAgent(false);
      // words the caller said during her turn without stopping her ("mm-hm") are their own bubble; after an
      // interruption the caller is still talking, so their bubble stays open
      if (!this.cutTurn) this.closeCaller();
      this.afterPlayback(() => { if (this.state !== 'ended') this.setState('listening'); });
    }
  }

  // each new turn of hers is a new bubble (Gemini can answer twice without the caller speaking in between)
  startAgentTurn() {
    if (this.agentOpen) return;
    this.agentOpen = true;
    this.agentStartedAt = performance.now();
    if (this.agentText) { this.agentText = ''; this.agentTurn++; }
  }

  // the caller finished a turn: their bubble is final, and whatever she says next is a new bubble
  closeCaller() {
    if (!this.callerText.trim()) { this.callerText = ''; return; }
    const late = this.lateCaller;
    this.emit('caller', { turn: this.callerTurn, text: this.callerText.trim(), done: true, before: late ? this.lateFor : null });
    this.callerText = ''; this.callerTurn++; this.lateCaller = false;
    if (!late) { this.agentText = ''; this.agentTurn++; this.agentOpen = false; }
  }

  closeAgent(cut) {
    if (!this.agentText.trim()) return;
    this.emit('agent', { turn: this.agentTurn, text: this.agentText.trim(), done: true, cut });
  }

  // ---------------------------------------------------------------- playback
  play(data) {
    const pcm = new Int16Array(b64.dec(data));
    if (!pcm.length) return;
    const buf = this.out.createBuffer(1, pcm.length, 24000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const src = this.out.createBufferSource();
    src.buffer = buf;
    src.connect(this.outGain);
    const t = Math.max(this.nextAt, this.out.currentTime + 0.04);
    src.start(t);
    this.nextAt = t + buf.duration;
    this.sources.add(src);
    src.onended = () => {
      this.sources.delete(src);
      if (!this.sources.size) this.drained();
    };
    this.setState('speaking');
  }

  stopPlayback() {
    for (const s of this.sources) { try { s.onended = null; s.stop(); } catch (_) { /* already stopped */ } }
    this.sources.clear();
    this.nextAt = 0;
    this.drained();
  }

  drained() {
    const cbs = this.waiters || [];
    this.waiters = [];
    cbs.forEach((f) => f());
  }

  afterPlayback(fn) {
    if (!this.sources.size) { fn(); return; }
    (this.waiters = this.waiters || []).push(fn);
  }

  outLevel() {
    if (!this.outAn || !this.sources.size) return 0;
    const a = new Float32Array(this.outAn.fftSize);
    this.outAn.getFloatTimeDomainData(a);
    let p = 0;
    for (let i = 0; i < a.length; i++) { const v = Math.abs(a[i]); if (v > p) p = v; }
    return p;
  }

  // ---------------------------------------------------------------- to Gemini
  toolResult(id, name, response) {
    this.pendingTools = Math.max(0, this.pendingTools - 1);
    if (!this.ws || this.ws.readyState !== 1) return;
    if (this.cancelled.has(id)) {
      // Gemini dropped this call, but our server already did it: tell her, so she doesn't think nothing happened
      const done = response.booked ? `booked (reference ${response.ref}, ${response.when})`
        : response.moved ? `moved to ${response.when} (reference ${response.ref})` : response.cancelled ? 'cancelled' : '';
      if (done) this.ws.send(JSON.stringify({ realtimeInput: { text: `(System note: the appointment was already ${done}.)` } }));
      return;
    }
    this.ws.send(JSON.stringify({ toolResponse: { functionResponses: [{ id, name, response }] } }));
  }

  setMuted(on) {
    this.muted = on;
    if (on && this.ready && this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
  }

  // hang up once she has finished what she is saying: no audio queued and none arriving for `quietMs` (at most `maxMs`)
  hangUpAfterSpeech(reason, maxMs = 10000, quietMs = 900) {
    const t0 = performance.now();
    let quietSince = 0;
    const tick = () => {
      if (this.ended) return;
      const now = performance.now();
      if (this.sources.size || !this.turnDone) quietSince = 0;
      else if (!quietSince) quietSince = now;
      if ((quietSince && now - quietSince >= quietMs) || now - t0 >= maxMs) { this.finish(reason); return; }
      setTimeout(tick, 100);
    };
    tick();
  }

  finish(reason, error = '') {
    if (this.ended) return;
    this.closeCaller(); this.closeAgent(false);
    this.ended = true;
    this.state = 'ended';
    clearInterval(this.levelTimer);
    try { this.stopPlayback(); } catch (_) { /* closing */ }
    try { if (this.ws && this.ws.readyState <= 1) this.ws.close(1000); } catch (_) { /* closing */ }
    try { this.micSrc && this.micSrc.disconnect(); this.micNode && this.micNode.disconnect(); } catch (_) { /* closing */ }
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    setTimeout(() => { try { this.mic && this.mic.close(); this.out && this.out.close(); } catch (_) { /* closing */ } }, 200);
    this.emit('state', { state: 'ended' });
    this.emit('end', { reason, error });
  }
}
