// Call page: a hands-free phone call with the receptionist.
// States: idle → ringing → speaking ⇄ listening → thinking → speaking … → ended. "muted" while the mic is off.
// Turn-taking: with speakers (default) the mic is open only while it is the caller's turn, because the browser's
// speech recogniser hears her voice from the speakers and writes it down as the caller's. The caller interrupts her by
// tapping the circle or pressing Space. In headphones mode the mic stays open while she talks, so the caller can
// interrupt by speaking. All text goes into the page with textContent (never innerHTML).
import { Voice } from './voice.js';
import { pickFiller, isEcho, isEchoWhileSpeaking, isBargeIn, formatClock, TalkOverDetector } from './voice-core.js';

const $ = (s) => document.querySelector(s);
const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
const END_OF_TURN_MS = 1000;  // silence after the last final words before she answers
const STILL_TALKING_MS = 1600; // same, when the browser has not finalised the words yet
const ECHO_TAIL_MS = 3000;    // after she stops, her last words can still arrive from the recogniser
const MIC_AFTER_HER_MS = 300; // speakers mode: open the mic this long after she stops (room echo dies down)
const GO_AHEAD_MS = 1300;     // after the caller cuts in: if they then say nothing, she says "Sorry, go ahead."

const el = {
  call: $('#call'), stateLabel: $('#state-label'), timer: $('#timer'), orb: $('#orb'), headline: $('#headline'),
  sub: $('#sub'), caption: $('#caption'), start: $('#start'), mute: $('#mute'), hang: $('#hang'), kbd: $('#kbd'),
  say: $('#say'), text: $('#text'), summary: $('#summary'), again: $('#again'), log: $('#log'), empty: $('#empty'), turns: $('#turns'), scripts: $('#scripts'), engine: $('#engine'),
};

const voice = new Voice(showEngine);
let call = null;        // {id, mode: 'live'|'demo', state, t0, muted, lastFiller, turns, outcome}
let timerId = 0;

// ---------- UI helpers ----------
const LABELS = { idle: 'Ready', ringing: 'Calling…', listening: 'Your turn', thinking: 'Thinking', speaking: 'Speaking',
  muted: 'Muted', ended: 'Call ended' };
let headphones = false;
try { headphones = localStorage.getItem('vr-headphones') === '1'; } catch (_) {}
const HINTS = {
  listening: 'Your turn. Go ahead and speak.',
  thinking: 'One moment…',
  speaking: 'Talk any time to interrupt.',
  muted: 'Your microphone is off. Unmute to talk, or type.',
  ringing: 'Connecting you to the front desk…',
};

function setState(s) {
  if (!call) return;
  if (call.state !== s) dbg('state ' + s);
  call.state = s;
  el.call.dataset.state = s;
  el.stateLabel.textContent = LABELS[s] || s;
  if (call.mode === 'live' && HINTS[s]) el.sub.textContent = HINTS[s];
  if (call.mode === 'demo' && s !== 'ended') el.sub.textContent = 'Sample call · a scripted caller talks to the real engine';
  syncMic();
}

function showEngine({ engine, loading, pct, error, device }) {
  const t = el.engine.querySelector('.txt');
  if (loading) { el.engine.dataset.s = 'loading'; t.textContent = `Natural voice · loading ${pct || 0}%`; }
  else if (engine === 'natural') { el.engine.dataset.s = 'natural'; t.textContent = 'Natural voice · ' + (device === 'webgpu' ? 'GPU' : 'CPU'); }
  else if (engine === 'system') { el.engine.dataset.s = 'system'; t.textContent = 'System voice'; }
  else { el.engine.dataset.s = 'none'; t.textContent = 'No voice in this browser'; }
  el.engine.title = error ? `Natural voice unavailable (${error}); using the browser's voice.` :
    engine === 'natural' ? `Kokoro neural voice, running on this device (${device === 'webgpu' ? 'graphics card' : 'processor'})` : 'The browser\'s own voice';
}

function addTurn(who, text, extra = '') {
  el.empty.hidden = true;
  const li = document.createElement('li');
  li.className = who + (extra ? ' ' + extra : '');
  if (who === 'event') li.textContent = text;
  else {
    const w = document.createElement('span');
    w.className = 'who';
    w.textContent = who === 'caller' ? (call?.mode === 'demo' ? 'Caller (sample)' : 'You') : 'Receptionist';
    const b = document.createElement('span');
    b.className = 'bubble';
    b.textContent = text;
    li.append(w, b);
  }
  el.log.append(li);
  el.log.scrollTop = el.log.scrollHeight;
  if (call && who !== 'event') { call.turns++; el.turns.textContent = `${call.turns} turn${call.turns === 1 ? '' : 's'}`; }
  return li;
}

function fmtStart(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso || '');
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  return `${day}, ${m[4]}:${m[5]}`;
}

async function api(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'HTTP ' + r.status);
  return r.json();
}

// ---------- orb level while listening ----------
// The page does not open the microphone itself (a second capture can starve the browser's speech recogniser):
// the orb moves when the recogniser reports sound or words.
let lastHeard = 0, soundOn = false;
function micLevel() {
  const since = Date.now() - lastHeard;
  if (since < 450) return 0.35 + 0.25 * Math.sin(Date.now() / 90);
  return soundOn ? 0.12 : 0;
}
let smooth = 0;
function animate() {
  let target = 0;
  if (voice.speaking) target = voice.level(); // her answers and the quick "let me check" fillers
  else if (call?.state === 'listening' && !call.muted) target = micLevel();
  smooth += (target - smooth) * 0.35;
  el.orb.style.setProperty('--lvl', smooth.toFixed(3));
  requestAnimationFrame(animate);
}
requestAnimationFrame(animate);

// ---------- speech recognition (hands-free) ----------
// Every final recogniser result gets a verdict: 'echo' (her own voice) or 'caller'. Words not answered yet survive a
// recogniser restart (`carry`).
let rec = null, results = [], consumed = 0, speakFrom = 0, endTimer = 0, echoRef = '', echoUntil = 0, carry = '';
let micTimer = 0, micTimerPending = false, lastEvent = 0, sessionStart = 0, failures = 0, goAheadTimer = 0;
const verdicts = new Map();
const FATAL = new Set(['not-allowed', 'service-not-allowed', 'audio-capture', 'network']);
const debug = new URLSearchParams(location.search).has('debug');
const dbgBox = debug ? document.body.appendChild(Object.assign(document.createElement('pre'), { className: 'debug' })) : null;
function dbg(msg) {
  if (!dbgBox) return;
  const t = ((performance.now() / 1000) % 1000).toFixed(1);
  dbgBox.textContent = `${t} ${msg}\n` + dbgBox.textContent.slice(0, 6000);
}
function micStatus(t) { const m = document.getElementById('micstat'); if (m) m.textContent = t; }

/** Should the recogniser be running right now? */
function micWanted() {
  if (!Rec || !call || call.mode !== 'live' || call.muted || !call.id || call.recDead) return false;
  if (call.state === 'listening') return true;
  return headphones && (call.state === 'speaking' || call.state === 'thinking');
}

/** Start or stop the recogniser to match the call state. */
function syncMic() {
  clearTimeout(micTimer);
  if (talkOverWanted()) talkOverStart(); else talkOverStop();
  if (!micWanted()) {
    if (rec) { carry = pending(); stopSession(); dbg('mic off'); }
    micStatus(call && call.mode === 'live' && !call.muted && call.state !== 'ended' ? 'Mic off while she talks' : '');
    return;
  }
  if (rec) return;
  // with speakers, wait a moment after she stops so the tail of her voice is not heard as the caller
  const wait = headphones || call.cutIn ? 0 : MIC_AFTER_HER_MS; // she stopped abruptly: no tail to wait for
  call.cutIn = false;
  micTimerPending = true;
  micTimer = setTimeout(recStart, wait);
}

// ---------- talking over her (speakers mode) ----------
// While she talks, the speech recogniser is off (it would write her voice down as the caller's). Instead a separate,
// echo-cancelled microphone stream is watched for loudness only; TalkOverDetector tells the caller's voice from her
// echo. It is opened only while she talks and closed before the recogniser starts.
let tod = null;
function talkOverWanted() {
  return !!call && call.mode === 'live' && !call.muted && !!call.id && call.state === 'speaking' && !headphones &&
    call.goAhead !== 'saying' &&
    voice.engine === 'natural' && !!navigator.mediaDevices?.getUserMedia;
}
async function talkOverStart() {
  if (tod) return;
  const t = { stream: null, timer: 0 };
  tod = t;
  const mine = call;
  try {
    t.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } });
  } catch (e) {
    if (tod === t) tod = null;
    dbg('talk-over mic unavailable: ' + e.name);
    return;
  }
  if (tod !== t || call !== mine || !talkOverWanted()) { t.stream.getTracks().forEach((x) => x.stop()); if (tod === t) tod = null; return; }
  const an = voice.ctx.createAnalyser();
  an.fftSize = 1024;
  const src = voice.ctx.createMediaStreamSource(t.stream);
  src.connect(an);
  t.nodes = [src, an];
  const buf = new Float32Array(an.fftSize);
  if (!call.det) call.det = new TalkOverDetector();
  call.det.reset();
  dbg('talk-over listening');
  t.timer = setInterval(() => {
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const x of buf) sum += x * x;
    const mic = Math.sqrt(sum / buf.length), out = voice.outRms();
    if (call && call.det.feed(mic, out, 20)) {
      dbg(`talk-over (mic ${mic.toFixed(3)}, her ${out.toFixed(3)}, echo gain ${call.det.echoGain.toFixed(2)})`);
      interrupt();
    }
  }, 20);
}
function talkOverStop() {
  const t = tod;
  tod = null;
  if (!t) return;
  clearInterval(t.timer);
  t.nodes?.forEach((n) => n.disconnect());
  t.stream?.getTracks().forEach((x) => x.stop());
}

function recStart() {
  micTimerPending = false;
  if (rec || !micWanted()) return;
  const r = new Rec();
  r.lang = 'en-IN'; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
  const alive = () => { if (rec === r) lastEvent = Date.now(); };
  r.onresult = (ev) => {
    if (rec !== r) return;
    alive(); results = ev.results; lastHeard = Date.now(); cancelGoAhead();
    const last = ev.results[ev.results.length - 1];
    if (last && !last.isFinal) dbg(`hearing "${last[0].transcript.trim()}"`);
    update();
  };
  r.onaudiostart = () => { r.audioOn = true; alive(); failures = 0; dbg('mic on'); micStatus('Mic on'); armGoAhead(); };
  r.onsoundstart = () => { alive(); soundOn = true; cancelGoAhead(); };
  r.onsoundend = () => { soundOn = false; };
  r.onspeechstart = () => { alive(); cancelGoAhead(); micStatus('Hearing you'); };
  r.onspeechend = () => micStatus('Mic on');
  r.onerror = (ev) => {
    if (rec !== r) return;
    dbg('rec error ' + ev.error);
    if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') return micBlocked();
    if (ev.error === 'network') {
      addTurn('event', 'Speech recognition is not available (needs internet, and Google Chrome or Edge: Brave, Arc and Opera do not support it). You can type instead.', 'err');
      micStatus('Speech service unavailable');
    } else if (ev.error === 'audio-capture') {
      addTurn('event', 'No microphone found. Check the input device in System Settings > Sound, or type instead.', 'err');
      micStatus('No microphone');
    }
    // Chrome does not always fire onend after an error: restart here ("aborted", "no-speech" ...)
    if (!FATAL.has(ev.error)) { failures++; restartRec('error ' + ev.error); }
    else { call.recDead = true; stopSession(); }
  };
  r.onend = () => { if (rec === r) restartRec('ended'); };
  rec = r; results = []; consumed = 0; speakFrom = 0; verdicts.clear();
  lastEvent = sessionStart = Date.now();
  try { r.start(); dbg('rec start'); } catch (e) { rec = null; dbg('rec start failed ' + e.message); }
}

function stopSession() {
  const r = rec;
  rec = null;
  results = []; consumed = 0; speakFrom = 0; verdicts.clear();
  if (r) { try { r.abort(); } catch (_) {} }
}

/** Throw away the current session (keeping words not answered yet) and open a new one. */
function restartRec(why) {
  if (!rec) return;
  carry = pending();
  stopSession();
  dbg(`rec restart (${why})` + (carry ? ` carry "${carry}"` : ''));
  clearTimeout(micTimer);
  micTimerPending = true;
  // back off when the same error repeats at once (e.g. another tab holds the recogniser)
  micTimer = setTimeout(recStart, [30, 250, 1000][Math.min(failures, 2)]);
}

function recStop() {
  clearTimeout(micTimer);
  micTimerPending = false;
  cancelGoAhead();
  clearTimeout(endTimer);
  stopSession();
  carry = '';
}

// Watchdog: Chrome's recogniser can go quiet without any error. Reopen a session that has given no sign of life for
// 6 s (harmless in a quiet room), or that is older than 45 s while nobody is talking.
setInterval(() => {
  if (!micWanted() || micTimerPending) return; // a pending start keeps its delay (the tail of her voice)
  if (!rec) { recStart(); return; }
  if (pending()) return;
  const now = Date.now();
  if (now - lastEvent > 6000) restartRec('no events for 6 s');
  else if (now - sessionStart > 45000 && now - lastHeard > 3000) restartRec('session age');
}, 2000);

// Speakers mode: the recogniser is off while she talks and opens after she stops, so its audio has no echo and the
// tail check would only throw away answers that repeat her words ("Friday" after "Thursday or Friday?").
function echoRefNow() { return headphones ? voice.saying || (Date.now() < echoUntil ? echoRef : '') : ''; }

/** Caller words not answered yet (from index `from`), echo removed. */
function pending(from = consumed, withCarry = true) {
  const ref = echoRefNow();
  const parts = withCarry && carry ? [carry] : [];
  for (let i = from; i < results.length; i++) {
    const r = results[i], seg = r[0].transcript.trim();
    if (!seg) continue;
    let v = verdicts.get(i);
    if (!v) {
      const echo = voice.saying ? isEchoWhileSpeaking(seg, voice.saying) : !!ref && isEcho(seg, ref);
      v = echo ? 'echo' : 'caller';
      if (r.isFinal) { verdicts.set(i, v); dbg(`final #${i} [${v}] "${seg}"`); }
    }
    if (v === 'caller') parts.push(seg);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
const lastIsInterim = () => results.length > consumed && !results[results.length - 1].isFinal;

function update() {
  if (!call || call.mode !== 'live') return;
  const heard = pending();
  if (!heard) return;
  if (call.state === 'thinking' || call.state === 'ringing') return; // kept: answered after her reply
  if (call.state === 'speaking') {
    // headphones mode only: two or more words she is not saying stop her
    const fresh = pending(Math.max(speakFrom, consumed), false);
    if (!isBargeIn(fresh, voice.saying)) return;
    dbg(`barge-in "${fresh}"`);
    interrupt();
  }
  if (call.state !== 'listening') return;
  el.caption.textContent = heard;
  clearTimeout(endTimer);
  endTimer = setTimeout(commit, lastIsInterim() ? STILL_TALKING_MS : END_OF_TURN_MS);
}

function commit() {
  if (!call || call.state !== 'listening') return;
  clearTimeout(endTimer);
  const text = pending();
  if (!text) return;
  consumed = results.length; carry = '';
  cancelGoAhead();
  el.caption.textContent = '';
  dbg(`turn "${text}"`);
  turn(text);
}

/** Stop her mid-sentence and hand the turn to the caller (tap, Space, or speech in headphones mode). */
function interrupt() {
  if (!call || call.state !== 'speaking' || call.goAhead === 'saying') return;
  voice.cancel();
  el.log.lastElementChild?.classList.add('cut');
  dbg('interrupted');
  window.__cutAt = performance.now(); // read by the browser tests
  call.cutIn = true;
  call.goAhead = 'armed'; // at most one "Sorry, go ahead." per interruption
  setState(call.muted ? 'muted' : 'listening');
  if (rec && rec.audioOn) armGoAhead(); // headphones mode: the recogniser is already listening
}

// Like a person: she stops; if the caller then says nothing she invites them to go on. The wait starts once the
// recogniser can actually hear (onaudiostart) and any sound or words from the caller cancel it.
function armGoAhead() {
  if (!call || call.goAhead !== 'armed') return;
  clearTimeout(goAheadTimer);
  const mine = call;
  goAheadTimer = setTimeout(() => {
    if (call !== mine || call.goAhead !== 'armed' || call.state !== 'listening' || soundOn || pending() ||
        Date.now() - lastHeard < GO_AHEAD_MS) return;
    call.goAhead = 'saying';
    addTurn('agent', 'Sorry, go ahead.');
    say('Sorry, go ahead.').finally(() => { if (call === mine) call.goAhead = null; });
  }, GO_AHEAD_MS);
}
function cancelGoAhead() {
  clearTimeout(goAheadTimer);
  if (call && call.goAhead === 'armed') call.goAhead = null;
}

function micBlocked() {
  if (!call) return;
  call.muted = true;
  recStop();
  el.mute.setAttribute('aria-pressed', 'true');
  el.say.hidden = false; el.kbd.setAttribute('aria-pressed', 'true');
  addTurn('event', 'Microphone blocked: allow it in the address bar, or type below.', 'err');
  setState('muted');
}

// ---------- the conversation ----------
async function turn(text, alreadyShown = false) {
  if (!call || !call.id) return;
  if (!alreadyShown) addTurn('caller', text);
  setState('thinking');
  const myCall = call;
  const req = api('/api/calls/' + encodeURIComponent(call.id) + '/say', { text });
  req.catch(() => {});
  // a person says "okay, let me check" while they look things up; skip it when the answer is a quick "sorry?"
  const early = await Promise.race([req.then((d) => d, () => null), new Promise((r) => setTimeout(() => r(undefined), 250))]);
  if (call !== myCall) return;
  const clarifying = early && /^(sorry|i didn't|pardon|could you)/i.test(early.reply);
  const filler = clarifying ? null : pickFiller(text, call.lastFiller);
  if (filler) {
    call.lastFiller = filler;
    echoRef = filler; echoUntil = Infinity;
    await voice.speak(filler);
    echoUntil = Date.now() + ECHO_TAIL_MS;
  }
  else await new Promise((r) => setTimeout(r, 180)); // a beat before answering, like a person
  let d;
  try { d = await req; } catch (e) {
    if (call !== myCall) return;
    if (e.message === 'call not found or expired') {
      addTurn('event', 'The call timed out. Start a new one.', 'err');
      return endCall();
    }
    addTurn('event', (e.name === 'TimeoutError' ? 'The server did not answer in time.' : 'Something went wrong: ' + e.message) +
      ' Please say that again.', 'err');
    return setState(call.muted ? 'muted' : 'listening');
  }
  if (call !== myCall) return;
  addTurn('agent', d.reply);
  const over = d.stage === 'done' || d.stage === 'handoff';
  if (over) call.outcome = d;
  await say(d.reply);
  if (call !== myCall) return;
  if (over) endCall();
}

/** Say something as the receptionist; returns false when the caller cut in. */
async function say(text) {
  // headphones mode: a clean recogniser session for each of her turns (Chrome's can stall); unanswered words are kept
  if (rec && call?.mode === 'live') restartRec('her turn');
  setState('speaking');
  speakFrom = results.length;
  echoRef = text; echoUntil = Infinity;
  const finished = await voice.speak(text);
  echoUntil = Date.now() + ECHO_TAIL_MS;
  if (finished && call && call.state === 'speaking') {
    setState(call.muted ? 'muted' : 'listening');
    update(); // anything the caller said meanwhile is answered now
  }
  return finished;
}

async function startCall(mode = 'live', title = '') {
  if (call) endCall(true);
  voice.unlock();
  el.log.replaceChildren();
  el.summary.hidden = true;
  el.say.hidden = true; el.kbd.setAttribute('aria-pressed', 'false');
  el.mute.setAttribute('aria-pressed', 'false');
  el.caption.textContent = '';
  el.call.classList.toggle('demo', mode === 'demo');
  call = { id: null, mode, state: 'idle', t0: 0, muted: false, lastFiller: null, turns: 0, outcome: null, recDead: false,
    det: null, cutIn: false, goAhead: null };
  const mine = call;
  el.headline.textContent = mode === 'demo' ? title || 'Sample call' : 'On a call';
  setState('ringing');
  el.timer.textContent = '0:00';

  const open = api('/api/calls');
  open.catch(() => {});
  open.then((d) => voice.prepare(d.reply), () => {}); // make her first words while the phone rings
  await voice.ring(1);
  if (call !== mine) return;
  let d;
  try { d = await open; } catch (e) {
    addTurn('event', 'Could not connect: ' + e.message, 'err');
    return endCall();
  }
  call.id = d.id;
  voice.blip(660, 0.08, 0.04);
  call.t0 = Date.now();
  clearInterval(timerId);
  timerId = setInterval(() => { if (call?.t0) el.timer.textContent = formatClock((Date.now() - call.t0) / 1000); }, 500);
  if (mode === 'live') {
    if (!Rec) {
      addTurn('event', 'This browser cannot recognise speech (try Chrome or Edge). Type your side of the call below.', 'err');
      call.muted = true; el.mute.setAttribute('aria-pressed', 'true');
      el.say.hidden = false; el.kbd.setAttribute('aria-pressed', 'true');
    }
  }
  addTurn('agent', d.reply);
  await say(d.reply);
}

function endCall(silent = false) {
  if (!call) return;
  const c = call;
  voice.cancel();
  recStop();
  talkOverStop();
  clearInterval(timerId);
  c.state = 'ended';
  el.call.dataset.state = 'ended';
  el.stateLabel.textContent = LABELS.ended;
  el.caption.textContent = '';
  el.say.hidden = true;
  call = null;
  if (silent) return;
  voice.blip(520, 0.12, 0.04);
  const secs = c.t0 ? (Date.now() - c.t0) / 1000 : 0;
  const r = c.outcome?.result || {};
  let title = 'Call ended', detail = '';
  if (r.action === 'handoff') { title = 'Handed to a person'; detail = 'The receptionist passed the caller to the team.'; }
  else if (r.ref) {
    title = { book: 'Appointment booked', reschedule: 'Appointment moved', cancel: 'Appointment cancelled' }[r.action] || 'Done';
    detail = `${fmtStart(r.start)} · reference ${r.ref}`;
  }
  el.headline.textContent = title;
  el.sub.textContent = [detail, secs ? `${formatClock(secs)} call` : ''].filter(Boolean).join(' · ');
  el.summary.hidden = false;
  addTurn('event', `${title}${r.ref ? ' · ref ' + r.ref : ''} · ${formatClock(secs)}`);
  setScriptsDisabled(false);
}

// ---------- controls ----------
el.start.addEventListener('click', () => startCall('live'));
el.again.addEventListener('click', () => startCall('live'));
el.hang.addEventListener('click', () => endCall());
el.mute.addEventListener('click', () => {
  if (!call || call.mode !== 'live' || !Rec) return;
  call.muted = !call.muted;
  el.mute.setAttribute('aria-pressed', String(call.muted));
  el.mute.setAttribute('aria-label', call.muted ? 'Unmute microphone' : 'Mute microphone');
  if (call.muted) { recStop(); el.caption.textContent = ''; if (call.state === 'listening') setState('muted'); else syncMic(); }
  else { call.recDead = false; if (call.state === 'muted') setState('listening'); else syncMic(); }
});
el.kbd.addEventListener('click', () => {
  const on = el.say.hidden;
  el.say.hidden = !on;
  el.kbd.setAttribute('aria-pressed', String(on));
  if (on) el.text.focus();
});
el.say.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const t = el.text.value.trim();
  if (!t || !call || call.mode !== 'live' || !call.id || call.state === 'thinking' || call.state === 'ringing') return;
  el.text.value = '';
  if (call.state === 'speaking') { voice.cancel(); el.log.lastElementChild?.classList.add('cut'); }
  clearTimeout(endTimer);
  carry = ''; // the typed text replaces anything said aloud and not answered yet
  consumed = results.length; carry = '';
  el.caption.textContent = '';
  turn(t);
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && call) endCall();
  const typing = ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement;
  if (ev.code === 'Space' && !typing && call?.state === 'speaking' && call.mode === 'live') { ev.preventDefault(); interrupt(); }
});
el.orb.addEventListener('click', () => { if (call?.mode === 'live') interrupt(); });
const hp = $('#headphones');
function showHeadphones() {
  hp.setAttribute('aria-pressed', String(headphones));
  hp.title = headphones ? 'Headphones on: the mic stays open while she talks' : 'Using speakers: the mic is off while she talks; talking over her (or a tap, or Space) stops her';
}
hp.addEventListener('click', () => {
  headphones = !headphones;
  try { localStorage.setItem('vr-headphones', headphones ? '1' : '0'); } catch (_) {}
  showHeadphones();
  if (call) syncMic();
});
showHeadphones();

$('#theme').addEventListener('click', () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('vr-theme', root.dataset.theme); } catch (_) {}
});

// ---------- sample calls ----------
const SAMPLE_NOTES = {
  'Book a first visit': 'Finds a slot and books it',
  'Prices and parking': 'Answers two FAQs',
  'Closed day': 'Offers the next open day',
  'Talk to a person': 'Hands over to the team',
};
function setScriptsDisabled(v) { el.scripts.querySelectorAll('button').forEach((b) => { b.disabled = v; }); }

async function playSample(s) {
  setScriptsDisabled(true);
  try {
    await startCall('demo', s.title);
    const mine = call;
    for (const line of s.lines) {
      if (call !== mine || !call.id) break;
      await new Promise((r) => setTimeout(r, 350));
      if (call !== mine) break;
      addTurn('caller', line);
      el.caption.textContent = line;
      setState('listening');
      await voice.speak(line, 'caller');
      if (call !== mine) break;
      el.caption.textContent = '';
      await turn(line, true);
    }
  } finally { setScriptsDisabled(false); }
}

fetch('/api/demo-calls').then((r) => r.json()).then((list) => {
  for (const s of list) {
    const b = document.createElement('button');
    b.type = 'button';
    const pl = document.createElement('span');
    pl.className = 'pl';
    pl.innerHTML = '<svg class="i"><use href="#i-play"/></svg>'; // static markup, no data
    const t = document.createElement('span');
    t.textContent = s.title;
    const small = document.createElement('small');
    small.textContent = SAMPLE_NOTES[s.title] || `${s.lines.length} lines`;
    t.append(small);
    b.append(pl, t);
    b.addEventListener('click', () => playSample(s));
    el.scripts.append(b);
  }
}).catch(() => {});

fetch('/health').then((r) => r.json()).then((h) => {
  if (!h.business) return;
  $('#biz').textContent = h.business;
  document.querySelector('.logo').textContent = h.business.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  document.title = 'AI receptionist · ' + h.business;
  el.headline.textContent = 'Call ' + h.business;
}).catch(() => {});

showEngine({ engine: voice.engine });
// Download the natural voice in the background (one time, cached) unless the user asked to save data.
if (!navigator.connection?.saveData) voice.loadNatural();
