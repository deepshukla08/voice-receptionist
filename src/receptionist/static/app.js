// Demo page. All text is inserted with textContent (never innerHTML).
(() => {
  const $ = (s) => document.querySelector(s);
  const log = $('#log'), text = $('#text'), sendBtn = $('#say button'), mic = $('#mic'), status = $('#status');
  let callId = null, busy = false;
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  const tts = 'speechSynthesis' in window;

  function add(who, msg) {
    const li = document.createElement('li');
    li.className = who;
    if (who !== 'event') {
      const w = document.createElement('span');
      w.className = 'who';
      w.textContent = who === 'caller' ? 'Caller' : 'Receptionist';
      li.append(w);
    }
    li.append(document.createTextNode(msg));
    log.append(li);
    log.scrollTop = log.scrollHeight;
  }

  function speak(msg, caller = false) {
    return new Promise((done) => {
      if (!tts || (!caller && !$('#speak').checked)) return done();
      const u = new SpeechSynthesisUtterance(msg);
      u.rate = 1.05; u.pitch = caller ? 1.3 : 1;
      // some browsers never fire 'end' (no voice installed): never wait longer than the text could take to say
      const t = setTimeout(done, Math.min(20000, 1500 + msg.length * 90));
      u.onend = u.onerror = () => { clearTimeout(t); done(); };
      speechSynthesis.speak(u);
    });
  }

  async function api(path, body) {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'HTTP ' + r.status);
    return r.json();
  }

  function setLive(on) {
    text.disabled = sendBtn.disabled = !on;
    mic.disabled = !on || !Rec;
  }

  async function start() {
    log.replaceChildren();
    const d = await api('/api/calls');
    callId = d.id;
    add('receptionist', d.reply);
    setLive(true);
    status.textContent = Rec ? 'Hold the mic button and speak, or type.' : 'This browser has no speech recognition: type instead.';
    await speak(d.reply);
  }

  async function send(msg, scripted = false) {
    if (!callId || busy || !msg.trim()) return;
    busy = true;
    add('caller', msg);
    if (scripted) await speak(msg, true);
    try {
      const d = await api('/api/calls/' + encodeURIComponent(callId) + '/say', { text: msg });
      add('receptionist', d.reply);
      if (d.stage === 'done' || d.stage === 'handoff') {
        add('event', d.stage === 'handoff' ? 'Call handed to a person' : 'Call ended' + (d.result.ref ? ' · booking ' + d.result.ref : ''));
        setLive(false);
        callId = null;
      }
      await speak(d.reply);
    } catch (e) {
      add('event', 'Error: ' + e.message);
    } finally { busy = false; }
  }

  $('#start').addEventListener('click', () => start().catch((e) => add('event', 'Error: ' + e.message)));
  $('#say').addEventListener('submit', (ev) => { ev.preventDefault(); const m = text.value; text.value = ''; send(m); });

  if (Rec) {
    const rec = new Rec();
    rec.lang = 'en-IN'; rec.interimResults = false; rec.maxAlternatives = 1;
    rec.onresult = (ev) => send(ev.results[0][0].transcript);
    rec.onerror = (ev) => { status.textContent = 'Mic: ' + ev.error; };
    rec.onend = () => mic.setAttribute('aria-pressed', 'false');
    const down = () => { if (tts) speechSynthesis.cancel(); mic.setAttribute('aria-pressed', 'true'); try { rec.start(); } catch (_) {} };
    const up = () => { try { rec.stop(); } catch (_) {} };
    mic.addEventListener('pointerdown', down);
    mic.addEventListener('pointerup', up);
    mic.addEventListener('pointerleave', up);
  } else {
    mic.title = 'Speech recognition is not available in this browser';
  }

  fetch('/api/demo-calls').then((r) => r.json()).then((list) => {
    for (const s of list) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = '▶ ' + s.title;
      b.addEventListener('click', async () => {
        document.querySelectorAll('#scripts button').forEach((x) => { x.disabled = true; });
        try {
          await start();
          for (const line of s.lines) { if (!callId) break; await send(line, true); }
        } finally { document.querySelectorAll('#scripts button').forEach((x) => { x.disabled = false; }); }
      });
      $('#scripts').append(b);
    }
  });
})();
