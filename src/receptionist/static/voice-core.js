// Pure helpers for the call page (no DOM, no audio), so they can be unit-tested with `node --test`.

/** Split a reply into sentences so speech can start on the first one and pause naturally between them. */
export function splitSentences(text) {
  const parts = String(text).replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/);
  const out = [];
  for (const p of parts) {
    if (!p) continue;
    // glue very short fragments ("Okay." "Sure.") to the next sentence: two tiny clips sound choppy
    if (out.length && out[out.length - 1].length < 14) out[out.length - 1] += ' ' + p;
    else out.push(p);
  }
  return out;
}

/**
 * Pieces to synthesise one by one: sentences, and long sentences cut at commas so each piece is at most ~`max`
 * characters. `pause` is the silence after the piece in seconds (longer after a full stop).
 */
export function speechChunks(text, max = 80) {
  const out = [];
  for (const sentence of splitSentences(text)) {
    if (sentence.length <= max) { out.push({ text: sentence, pause: 0.22 }); continue; }
    const parts = sentence.split(/(?<=,)\s+/);
    let cur = '';
    for (const part of parts) {
      if (cur && (cur + ' ' + part).length > max && cur.length >= 20) { out.push({ text: cur, pause: 0.06 }); cur = part; }
      else cur = cur ? cur + ' ' + part : part;
    }
    if (cur) out.push({ text: cur, pause: 0.22 });
  }
  return out;
}

const LOOKUP = /\b(book|booking|appointment|available|availability|slot|free|reschedul\w*|move|change|cancel\w*|today|tomorrow|next|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|afternoon|evening|o'?clock|\d{1,2}(:\d{2})?\s*(am|pm)?)\b/i;
const QUESTION = /\b(how much|price|cost|fee|where|parking|address|insurance|claim|open|hours|timing|close)\b|\?$/i;

export const FILLERS = {
  lookup: ['Let me check.', 'One sec, let me look.', 'Okay, let me have a look.'],
  question: ['Sure.', 'Good question.', 'Of course.'],
  ack: ['Okay.', 'Mm-hm.', 'Right.', 'Got it.'],
};
export const ALL_FILLERS = [...FILLERS.lookup, ...FILLERS.question, ...FILLERS.ack];

/**
 * Pick a short spoken filler for what the caller just said, or null for none.
 * `rand` is injectable for tests. Lookups always get one (it covers the wait); other turns only sometimes,
 * and never the same filler twice in a row.
 */
export function pickFiller(heard, last = null, rand = Math.random) {
  const t = String(heard).trim();
  if (!t) return null;
  let kind = 'ack', chance = 0.45;
  if (/\b(yes|yeah|yep|sure|correct|that's right|confirm)\b/i.test(t) && t.split(/\s+/).length <= 3) {
    kind = 'ack'; chance = 0.3;
  } else if (LOOKUP.test(t)) { kind = 'lookup'; chance = 1; }
  else if (QUESTION.test(t)) { kind = 'question'; chance = 0.6; }
  if (rand() >= chance) return null;
  const pool = FILLERS[kind].filter((f) => f !== last);
  return pool[Math.floor(rand() * pool.length) % pool.length];
}

const words = (s) => String(s).toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);

const ANSWERS = new Set(['yes', 'yeah', 'yep', 'no', 'nope', 'okay', 'ok', 'sure', 'thanks', 'hello', 'hi', 'bye', 'sorry', 'wait', 'stop']);

/**
 * True when what the mic heard is probably the receptionist's own voice coming back through the speakers.
 * Echo arrives as runs of her exact words, so compare word pairs, not single words: a caller who says
 * "can I book a first visit" shares words with her greeting but not its word pairs.
 */
export function isEcho(heard, spoken) {
  const h = words(heard), s = words(spoken);
  if (!h.length) return true;
  if (!s.length) return false;
  if (h.length === 1) return s.includes(h[0]) && !ANSWERS.has(h[0]);
  const pairs = new Set(s.slice(1).map((w, i) => s[i] + ' ' + w));
  const hp = h.slice(1).map((w, i) => h[i] + ' ' + w);
  return hp.filter((x) => pairs.has(x)).length / hp.length >= 0.6;
}

/**
 * Should words heard while she is talking stop her? Only when at least two of them are words she is not saying:
 * echo through laptop speakers often comes back misheard ("Hi, thanks for calling" -> "hi friends").
 */
export function isBargeIn(heard, spoken) {
  const h = words(heard);
  if (h.length < 2) return false;
  if (isEcho(heard, spoken)) return false;
  const said = new Set(words(spoken));
  const novel = h.filter((w) => !said.has(w));
  return novel.length >= 2 && novel.length / h.length >= 0.5;
}

/**
 * Looser echo test for chunks heard while she is actually talking: her voice through laptop speakers comes back
 * misheard, so a chunk that shares her words and adds at most one new word ("hi friends" for "Hi, thanks") is echo.
 * A chunk with none of her words ("hello", "yes") is the caller.
 */
export function isEchoWhileSpeaking(heard, spoken) {
  if (isEcho(heard, spoken)) return true;
  const said = new Set(words(spoken));
  const h = words(heard);
  const shared = h.filter((w) => said.has(w)).length;
  return shared > 0 && h.length - shared < 2;
}

/** 0:07, 1:42, 12:03 */
export function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Rank system voices so the fallback sounds as natural as the device allows. Higher is better; -1 = unusable. */
export function scoreVoice(v) {
  if (!v || !/^en[-_]/i.test(v.lang || '')) return -1;
  const n = (v.name || '').toLowerCase();
  let s = 0;
  if (/natural|neural|online/.test(n)) s += 50;       // Edge/Windows neural voices
  if (/google (uk|us) english/.test(n)) s += 30;       // Chrome's network voices
  if (/(premium|enhanced|siri)/.test(n)) s += 35;      // macOS downloaded voices
  if (/samantha|karen|serena|moira|daniel|aria|jenny|sonia|libby/.test(n)) s += 15;
  if (/female|aria|jenny|sonia|libby|samantha|karen|serena|moira/.test(n)) s += 3;
  if (/compact|espeak|robot|zarvox|whisper|bad news|bells|boing|bubbles|cellos|trinoids|albert|jester|organ/.test(n)) s -= 60;
  if (/^en[-_](gb|us|in|au)/i.test(v.lang)) s += 2;
  if (v.localService === false) s += 5;
  return s;
}
