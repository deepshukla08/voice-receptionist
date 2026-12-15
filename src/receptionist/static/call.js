// The call page: start an AI voice call to one receptionist, show what is said, run her tool calls on our server.
import { LiveCall } from '/static/live.js';
import { theme, esc, fmtClock, rememberAgent } from '/static/common.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const agentId = params.get('agent') || 'lakeside';
const DEBUG = params.has('debug');
const LABEL = { idle: 'Ready', connecting: 'Connecting…', thinking: 'Thinking…', speaking: 'Speaking', listening: 'Listening', ended: 'Call ended' };
const TOOL_NOTE = {
  check_availability: (a) => `Checking free times${a.date ? ' · ' + a.date : ''}${a.time ? ' ' + a.time : ''}`,
  book_appointment: () => 'Booking the appointment',
  find_booking: () => 'Looking up the booking',
  reschedule_appointment: () => 'Moving the booking',
  cancel_appointment: () => 'Cancelling the booking',
  transfer_to_human: () => 'Passing you to the team',
  end_call: () => 'Ending the call',
};

let info = null;
let call = null;
let timer = null;
let startedAt = 0;
let bubbles = {};
let outcome = null;
const dbg = DEBUG ? document.body.appendChild(Object.assign(document.createElement('pre'), { className: 'debug' })) : null;

function log(msg) {
  if (!dbg) return;
  dbg.textContent += `${((performance.now() - startedAt) / 1000).toFixed(1)} ${msg}\n`;
  dbg.scrollTop = dbg.scrollHeight;
}

function setState(s) {
  $('call').dataset.state = s;
  $('state-label').textContent = LABEL[s] || s;
}

// ---------------------------------------------------------------- page data
async function load() {
  theme($('theme'));
  try {
    const r = await fetch(`/api/agents/${encodeURIComponent(agentId)}`);
    if (!r.ok) throw new Error(r.status === 404 ? 'This receptionist does not exist (or was removed).' : 'Could not load the receptionist.');
    info = await r.json();
  } catch (ex) {
    $('biz').textContent = 'Not found';
    $('headline').textContent = 'Receptionist not found';
    $('sub').innerHTML = `${esc(ex.message)} <a href="/">Go back</a>.`;
    return;
  }
  document.title = `Call ${info.name} · AI receptionist`;
  $('biz').textContent = info.name;
  $('about').textContent = info.about ? `AI receptionist · ${info.about}` : 'AI receptionist';
  $('logo').textContent = info.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  $('headline').textContent = `Call ${info.name}`;
  $('hours').innerHTML = info.hours.map((h) => `<li><span>${esc(h.day)}</span><b>${esc(h.hours)}</b></li>`).join('');
  $('services').innerHTML = info.services.map((s) => `<li><span>${esc(s.name)} <small>${s.minutes} min</small></span><b>${esc(s.price || '')}</b></li>`).join('');
  $('kb-hint').textContent = info.knowledge_chars ? `+ ${Math.round(info.knowledge_chars / 1000) || 1}k characters of documents` : '';
  $('limit').textContent = info.max_call_seconds >= 60 ? `${Math.round(info.max_call_seconds / 60)} minutes` : `${info.max_call_seconds} seconds`;
  if (!info.demo) {
    rememberAgent({ id: agentId, name: info.name });
    const first = info.services[0] ? info.services[0].name : 'an appointment';
    $('empty').querySelector('.can').innerHTML = (info.can_book
      ? `<li><b>Book</b><span>“Hi, can I book ${esc(first)} for tomorrow?”</span></li>` : '')
      + '<li><b>Ask</b><span>Ask anything from the documents you uploaded.</span></li>'
      + '<li><b>Interrupt</b><span>Start talking while she is speaking. She stops.</span></li>'
      + '<li><b>Off-script</b><span>Ask something she was not told. She should say she does not know.</span></li>';
  }
  const h = await fetch('/health').then((r) => r.json()).catch(() => ({}));
  if (!h.voice_ai) {
    $('start-note').textContent = 'The AI voice is not switched on for this server yet.';
    return;
  }
  $('start').disabled = false;
}

// ---------------------------------------------------------------- transcript
function bubble(who, turn, text, { done, cut, before } = {}) {
  const key = `${who}-${turn}`;
  let li = bubbles[key];
  if (!li) {
    li = document.createElement('li');
    li.className = who;
    li.innerHTML = `<span class="who">${who === 'agent' ? 'Receptionist' : 'You'}</span><div class="bubble"></div>`;
    const anchor = before !== null && before !== undefined ? bubbles[`agent-${before}`] : null;
    if (anchor) anchor.before(li); else $('log').append(li);
    bubbles[key] = li;
    $('empty').hidden = true;
  }
  li.querySelector('.bubble').textContent = text;
  li.classList.toggle('typing', !done);
  if (cut) li.classList.add('cut');
  $('log').scrollTop = $('log').scrollHeight;
}

function note(text, kind = '') {
  const li = document.createElement('li');
  li.className = `event ${kind}`;
  li.textContent = text;
  $('log').append(li);
  $('empty').hidden = true;
  $('log').scrollTop = $('log').scrollHeight;
  return li;
}

// ---------------------------------------------------------------- the call
async function start() {
  // audio must be started inside the click itself (Safari), before any await
  const outCtx = new AudioContext({ sampleRate: 24000 });
  const micCtx = new AudioContext();
  outCtx.resume(); micCtx.resume();
  const dropAudio = () => { outCtx.close(); micCtx.close(); };
  $('start').disabled = true;
  $('summary').hidden = true;
  $('log').innerHTML = '';
  bubbles = {};
  outcome = null;
  startedAt = performance.now();
  setState('connecting');
  $('sub').textContent = 'Allow the microphone when your browser asks.';
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (_) {
    dropAudio();
    return fail('Microphone blocked. Allow it in the address bar, then try again.');
  }
  let s;
  try {
    const r = await fetch(`/api/agents/${encodeURIComponent(agentId)}/calls`, { method: 'POST' });
    s = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(s.detail || 'Could not start the call.');
  } catch (ex) {
    stream.getTracks().forEach((t) => t.stop());
    dropAudio();
    return fail(ex.message);
  }
  $('sub').textContent = 'Connected. Talk naturally: she stops when you speak.';
  call = new LiveCall({ wsUrl: s.ws_url, token: s.token, setup: s.setup, greet: s.greet, outCtx, micCtx });
  call.addEventListener('log', (e) => log(e.detail.msg));
  call.addEventListener('state', (e) => setState(e.detail.state));
  call.addEventListener('caller', (e) => bubble('caller', e.detail.turn, e.detail.text, e.detail));
  call.addEventListener('agent', (e) => bubble('agent', e.detail.turn, e.detail.text, e.detail));
  call.addEventListener('level', (e) => {
    const lvl = call.state === 'speaking' ? e.detail.out : e.detail.mic;
    $('orb').style.setProperty('--lvl', Math.min(1, lvl * 2.2).toFixed(3));
  });
  call.addEventListener('tool', (e) => runTool(call, s.call, e.detail));
  call.addEventListener('end', (e) => ended(e.detail));
  const limit = s.max_call_seconds || 180;
  timer = setInterval(() => {
    const t = (performance.now() - startedAt) / 1000;
    $('timer').textContent = fmtClock(t);
    if (t > limit - 15 && !$('timer').classList.contains('warn')) $('timer').classList.add('warn');
    if (t > limit) { outcome = outcome || { kind: 'limit' }; call.finish('limit'); }
  }, 250);
  try {
    await call.start(stream);
  } catch (ex) {
    log('start failed ' + ex);
    call.finish('error', 'Could not use the microphone audio.');
  }
}

async function runTool(c, callId, { id, name, args }) {
  const tag = note((TOOL_NOTE[name] || (() => name))(args));
  let result;
  try {
    const r = await fetch(`/api/live/${encodeURIComponent(callId)}/tool`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, args }),
    });
    result = r.ok ? (await r.json()).result : { ok: false, error: 'The booking system did not answer.' };
  } catch (_) {
    result = { ok: false, error: 'The booking system did not answer.' };
  }
  log(`tool result ${name} ${JSON.stringify(result)}`);
  if (result.booked || result.moved || result.cancelled) {
    tag.classList.add('ok');
    tag.textContent = result.booked ? `Booked · ${result.when} · ref ${result.ref}`
      : result.moved ? `Moved · ${result.when} · ref ${result.ref}` : `Cancelled · ${result.was}`;
    outcome = { kind: result.booked ? 'booked' : result.moved ? 'moved' : 'cancelled', ...result };
  } else if (result.ok === false) {
    tag.textContent += /clear yes/.test(result.error || '') ? ' · waiting for your yes' : ' · ' + (result.error || 'not done');
  } else if (name === 'check_availability') {
    tag.textContent += result.available === true ? ' · free' : result.available === false ? ' · not free' : '';
  }
  // ending tools don't block her: she says goodbye / "please hold" while they run. No reply (even a SILENT one makes
  // her say goodbye again in a real call); hang up once her turn is over and the audio has played out
  if (name === 'end_call' || name === 'transfer_to_human') {
    if (name === 'transfer_to_human') outcome = outcome || { kind: 'handoff' };
    c.hangUpAfterSpeech(name === 'end_call' ? 'agent' : 'handoff');
    return;
  }
  c.toolResult(id, name, result);
  if (c.ended && outcome) renderOutcome();   // a booking that finished after the caller hung up
}

// the call could not start: back to the start screen with the reason
function fail(msg) {
  setState('idle');
  $('headline').textContent = info ? `Call ${info.name}` : 'Call the front desk';
  $('sub').textContent = msg;
  $('start').disabled = false;
}

function hangUp() {
  if (call && !call.ended) call.finish('caller');
}

function ended({ reason, error }) {
  clearInterval(timer);
  setState('ended');
  $('timer').classList.remove('warn');
  $('orb').style.setProperty('--lvl', 0);
  $('mute').setAttribute('aria-pressed', 'false');
  if (error) note(`The call dropped: ${error}`, 'err');
  if (reason === 'limit') note('Demo calls are limited to keep the demo free for everyone.');
  renderOutcome();
  $('summary').hidden = false;
  $('headline').textContent = 'Call ended';
  $('sub').textContent = error ? 'Something went wrong. Try calling again.' : 'Thanks for trying it.';
  $('start').disabled = false;
}

function renderOutcome() {
  const o = outcome || {};
  const html = {
    booked: `<span class="tick"><svg class="i"><use href="#i-check"/></svg></span><div><b>Booked</b><span>${esc(o.service || '')} · ${esc(o.when || '')}<br>Reference ${esc(o.ref || '')}</span></div>`,
    moved: `<span class="tick"><svg class="i"><use href="#i-check"/></svg></span><div><b>Moved</b><span>${esc(o.when || '')} · ref ${esc(o.ref || '')}</span></div>`,
    cancelled: `<span class="tick"><svg class="i"><use href="#i-check"/></svg></span><div><b>Cancelled</b><span>${esc(o.was || '')}</span></div>`,
    handoff: '<div><b>Passed to the team</b><span>In a real setup the call transfers to a person here.</span></div>',
  }[o.kind] || '<div><b>Call ended</b></div>';
  $('outcome').innerHTML = html;
}

$('start').addEventListener('click', start);
$('again').addEventListener('click', start);
$('hang').addEventListener('click', hangUp);
$('mute').addEventListener('click', () => {
  if (!call || call.ended) return;
  const on = $('mute').getAttribute('aria-pressed') !== 'true';
  $('mute').setAttribute('aria-pressed', String(on));
  call.setMuted(on);
  $('state-label').textContent = on ? 'Muted' : LABEL[call.state];
});
window.addEventListener('beforeunload', hangUp);
window.__call = () => call;
load();
