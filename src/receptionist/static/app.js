// Call page: a hands-free phone call with the receptionist.
// States: idle → ringing → speaking ⇄ listening → thinking → speaking … → ended. "muted" while the mic is off.
// The mic stays open while she talks so the caller can cut in (barge-in); what the mic hears that matches her own
// words is treated as echo and ignored. All text goes into the page with textContent (never innerHTML).
import { Voice } from './voice.js';
import { pickFiller, isEcho, isEchoWhileSpeaking, isBargeIn, formatClock } from './voice-core.js';

const $ = (s) => document.querySelector(s);
const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
const END_OF_TURN_MS = 1000;  // silence after the last final words before she answers
const STILL_TALKING_MS = 1600; // same, when the browser has not finalised the words yet
const ECHO_TAIL_MS = 3000;    // after she stops, her last words can still arrive from the recogniser

const el = {
  call: $('#call'), stateLabel: $('#state-label'), timer: $('#timer'), orb: $('#orb'), headline: $('#headline'),
  sub: $('#sub'), caption: $('#caption'), start: $('#start'), mute: $('#mute'), hang: $('#hang'), kbd: $('#kbd'),
  say: $('#say'), text: $('#text'), summary: $('#summary'), again: $('#again'), log: $('#log'), empty: $('#empty'), turns: $('#turns'), scripts: $('#scripts'), engine: $('#engine'),
};

const voice = new Voice(showEngine);
let call = null;        // {id, mode: 'live'|'demo', state, t0, muted, lastFiller, turns, outcome}
let timerId = 0;

// ---------- UI helpers ----------
const LABELS = { idle: 'Ready', ringing: 'Calling…', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking',
  muted: 'Muted', ended: 'Call ended' };
const HINTS = {
  listening: 'Go ahead, I\'m listening.',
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
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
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
// Every recogniser result gets a verdict once it is final: 'echo' (her own voice through the speakers) or 'caller'.
// Nothing the caller says is thrown away: words said while she talks or thinks stay pending and become the next turn.
let rec = null, results = [], consumed = 0, speakFrom = 0, endTimer = 0, echoRef = '', echoUntil = 0, carry = '';
const verdicts = new Map();
const debug = new URLSearchParams(location.search).has('debug');
const dbgBox = debug ? document.body.appendChild(Object.assign(document.createElement('pre'), { className: 'debug' })) : null;
function dbg(msg) {
  if (!dbgBox) return;
  const t = ((performance.now() / 1000) % 1000).toFixed(1);
  dbgBox.textContent = `${t} ${msg}\n` + dbgBox.textContent.slice(0, 6000);
}

let lastEvent = 0, sessionStart = 0;
const FATAL = new Set(['not-allowed', 'service-not-allowed', 'audio-capture', 'network']);

function recStart() {
  if (!Rec || !call || call.mode !== 'live' || call.muted || rec || call.state === 'ended') return;
  const r = new Rec();
  r.lang = 'en-IN'; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
  const alive = () => { if (rec === r) lastEvent = Date.now(); };
  r.onresult = (ev) => {
    if (rec !== r) return;
    alive(); results = ev.results; lastHeard = Date.now();
    const last = ev.results[ev.results.length - 1];
    if (last && !last.isFinal) dbg(`hearing "${last[0].transcript.trim()}"`);
    update();
  };
  r.onaudiostart = () => { alive(); dbg('mic audio started'); micStatus('Mic on'); };
  r.onsoundstart = () => { alive(); soundOn = true; };
  r.onsoundend = () => { soundOn = false; };
  r.onspeechstart = () => { alive(); micStatus('Hearing you'); };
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
    if (!FATAL.has(ev.error)) restartRec('error ' + ev.error);
  };
  r.onend = () => { if (rec === r) restartRec('ended'); };
  rec = r; results = []; consumed = 0; speakFrom = 0; verdicts.clear();
  lastEvent = sessionStart = Date.now();
  try { r.start(); dbg('rec start'); } catch (_) { rec = null; }
}

/** Throw away the current session (keeping words not answered yet) and open a new one. */
function restartRec(why) {
  const r = rec;
  if (!r) return;
  carry = pending();
  rec = null;
  results = []; consumed = 0; speakFrom = 0; verdicts.clear();
  try { r.abort(); } catch (_) {}
  dbg(`rec restart (${why})` + (carry ? ` carry "${carry}"` : ''));
  if (call && call.mode === 'live' && !call.muted && call.state !== 'ended') setTimeout(recStart, 30);
}

// Watchdog: Chrome's recogniser can go quiet without any error. While a call is live, reopen a session that has
// given no sign of life for 6 s (harmless in a quiet room), or that is older than 45 s while nobody is talking.
setInterval(() => {
  if (!call || call.mode !== 'live' || call.muted || call.state === 'ended') return;
  if (!rec) { if (call.state === 'listening' || call.state === 'speaking') recStart(); return; }
  if (pending() || call.state === 'thinking') return;
  const now = Date.now();
  if (now - lastEvent > 6000) restartRec('no events for 6 s');
  else if (call.state === 'listening' && now - sessionStart > 45000 && now - lastHeard > 3000) restartRec('session age');
}, 2000);

function recStop() {
  const r = rec;
  rec = null;
  clearTimeout(endTimer);
  results = []; consumed = 0; speakFrom = 0; verdicts.clear(); carry = '';
  if (r) { try { r.abort(); } catch (_) {} }
}

function micStatus(t) { const m = document.getElementById('micstat'); if (m) m.textContent = t; }

function echoRefNow() { return voice.saying || (Date.now() < echoUntil ? echoRef : ''); }

/** Caller words not answered yet (from index `from`), echo removed. */
function pending(from = consumed, withCarry = true) {
  const ref = echoRefNow();
  const parts = withCarry && carry ? [carry] : [];
  for (let i = from; i < results.length; i++) {
    const r = results[i], seg = r[0].transcript.trim();
    if (!seg) continue;
    let v = verdicts.get(i);
    if (!v) {
      const echo = voice.saying ? isEchoWhileSpeaking(seg, voice.saying) : ref && isEcho(seg, ref);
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
  if (call.state === 'thinking' || call.state === 'ringing') return; // kept: it is answered after her reply
  if (call.state === 'speaking') {
    // barge-in: two or more words of the caller that started while she was talking
    const fresh = pending(Math.max(speakFrom, consumed), false);
    if (!isBargeIn(fresh, voice.saying)) return; // too short, or mostly her own (misheard) words
    dbg(`barge-in "${fresh}"`);
    voice.cancel();
    el.log.lastElementChild?.classList.add('cut');
    setState('listening');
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
  el.caption.textContent = '';
  dbg(`turn "${text}"`);
  turn(text);
}

function micBlocked() {
  if (!call) return;
  recStop();
  call.muted = true;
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
  if (filler) { call.lastFiller = filler; await voice.speak(filler); }
  else await new Promise((r) => setTimeout(r, 180)); // a beat before answering, like a person
  let d;
  try { d = await req; } catch (e) {
    if (call !== myCall) return;
    addTurn('event', e.message === 'call not found or expired' ? 'The call timed out. Start a new one.' : 'Something went wrong: ' + e.message, 'err');
    return endCall();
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
  // a clean recogniser session for each of her turns (Chrome's can stall after a while); unanswered words are kept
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
  call = { id: null, mode, state: 'idle', t0: 0, muted: false, lastFiller: null, turns: 0, outcome: null };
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
    } else {
      recStart();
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
  if (call.muted) { recStop(); el.caption.textContent = ''; if (call.state === 'listening') setState('muted'); }
  else { recStart(); if (call.state === 'muted') setState('listening'); }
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
  if (!t || !call || !call.id || call.state === 'thinking' || call.state === 'ringing') return;
  el.text.value = '';
  if (call.state === 'speaking') { voice.cancel(); el.log.lastElementChild?.classList.add('cut'); }
  clearTimeout(endTimer);
  consumed = results.length; carry = '';
  el.caption.textContent = '';
  turn(t);
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && call) endCall();
});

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
