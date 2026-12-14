// Run: node --test tests/js
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitSentences, pickFiller, isEcho, formatClock, scoreVoice, FILLERS } from '../../src/receptionist/static/voice-core.js';

test('splits sentences and glues tiny fragments', () => {
  assert.deepEqual(splitSentences('Okay. I have 10:00 or 11:30 on Tuesday. Which one suits you?'),
    ['Okay. I have 10:00 or 11:30 on Tuesday.', 'Which one suits you?']);
  assert.deepEqual(splitSentences('  It is 1,500 rupees.  '), ['It is 1,500 rupees.']);
  assert.deepEqual(splitSentences(''), []);
  // decimals and times do not split
  assert.equal(splitSentences('Your slot is at 10.30 tomorrow.').length, 1);
});

test('lookups always get a lookup filler', () => {
  for (const heard of ['next Tuesday', 'Can I book a massage?', 'at 3pm']) {
    assert.ok(FILLERS.lookup.includes(pickFiller(heard, null, () => 0.99)), heard);
  }
  assert.ok(FILLERS.lookup.includes(pickFiller('next Tuesday', null, () => 0.5)));
});

test('fillers are optional for small talk and never repeat', () => {
  assert.equal(pickFiller('my name is Meera', null, () => 0.9), null);
  const f = pickFiller('my name is Meera', 'Okay.', () => 0);
  assert.notEqual(f, 'Okay.');
  assert.equal(pickFiller('   '), null);
});

test('echo of the receptionist does not count as barge-in', () => {
  const spoken = 'We are at 12 Lake Road, next to the post office.';
  assert.equal(isEcho('next to the post office', spoken), true);
  assert.equal(isEcho('post', spoken), true);
  assert.equal(isEcho('yes', 'Shall I book it? Say yes or no.'), false); // a real answer, even if she said it
  assert.equal(isEcho('sorry can I book for Friday instead', spoken), false);
  // shares common words with her greeting, but it is the caller talking
  const greeting = 'Thank you for calling Lakeside Physio. I can book, move or cancel an appointment. How can I help?';
  assert.equal(isEcho('can I book a first', greeting), false);
  assert.equal(isEcho('I can book move or cancel', greeting), true);
});

test('clock format', () => {
  assert.equal(formatClock(7), '0:07');
  assert.equal(formatClock(102), '1:42');
  assert.equal(formatClock(-3), '0:00');
});

test('voice ranking prefers natural voices and rejects novelty ones', () => {
  const natural = { name: 'Microsoft Aria Online (Natural) - English (United States)', lang: 'en-US', localService: false };
  const google = { name: 'Google UK English Female', lang: 'en-GB', localService: false };
  const basic = { name: 'Fred', lang: 'en-US', localService: true };
  const novelty = { name: 'Bubbles', lang: 'en-US', localService: true };
  const french = { name: 'Thomas', lang: 'fr-FR' };
  assert.ok(scoreVoice(natural) > scoreVoice(google));
  assert.ok(scoreVoice(google) > scoreVoice(basic));
  assert.ok(scoreVoice(novelty) < 0);
  assert.equal(scoreVoice(french), -1);
});

test('"I am" is not a time', () => {
  assert.equal(pickFiller('I am Meera Iyer', null, () => 0.9), null);
});

test('long sentences are cut at commas for the CPU voice', async () => {
  const { speechChunks } = await import('../../src/receptionist/static/voice-core.js');
  const c = speechChunks('Thank you for calling Lakeside Physio. I can book, move or cancel an appointment, or answer questions about prices, opening hours and how to find us. How can I help?');
  assert.ok(c.every((x) => x.text.length <= 80), JSON.stringify(c));
  assert.equal(c.map((x) => x.text).join(' ').replace(/\s+/g, ' '),
    'Thank you for calling Lakeside Physio. I can book, move or cancel an appointment, or answer questions about prices, opening hours and how to find us. How can I help?');
  assert.equal(c[c.length - 1].pause, 0.22);
});

test('misheard echo does not count as an interruption; a real one does', async () => {
  const { isBargeIn } = await import('../../src/receptionist/static/voice-core.js');
  const greeting = 'Hi, thanks for calling Lakeside Physio. How can I help you today?';
  assert.equal(isBargeIn('hi friends', greeting), false);            // seen in a real call log
  assert.equal(isBargeIn('how can I help you', greeting), false);
  assert.equal(isBargeIn('hello', greeting), false);                 // one word
  assert.equal(isBargeIn('sorry can I book for Friday', greeting), true);
  assert.equal(isBargeIn('wait wait stop', 'Your appointment is on Monday at 10 AM.'), true);
});

test('while she talks, misheard echo is echo but the caller is not', async () => {
  const { isEchoWhileSpeaking } = await import('../../src/receptionist/static/voice-core.js');
  const greeting = 'Hi, thanks for calling Lakeside Physio. How can I help you today?';
  assert.equal(isEchoWhileSpeaking('hi friends', greeting), true);
  assert.equal(isEchoWhileSpeaking('hello', greeting), false);
  assert.equal(isEchoWhileSpeaking('can you hear me', greeting), false);
  assert.equal(isEchoWhileSpeaking('yes', 'Shall I book it?'), false);
});

test('talk-over detector: ignores her echo and noise, fires on the caller', async () => {
  const { TalkOverDetector } = await import('../../src/receptionist/static/voice-core.js');
  const her = (t) => 0.1 + 0.05 * Math.sin(t / 3);
  // her voice comes back at 40% (no echo cancellation), room noise 0.003
  const d = new TalkOverDetector();
  let fired = -1;
  for (let t = 0; t < 150; t++) if (d.feed(0.003 + 0.4 * her(t), her(t))) fired = t;
  assert.equal(fired, -1, 'her own echo must not trigger');
  for (let t = 150; t < 220; t++) if (d.feed(0.003 + 0.4 * her(t) + 0.15, her(t)) && fired < 0) fired = t;
  assert.ok(fired >= 150 + 15 && fired <= 150 + 17, 'fires after ~320 ms of talking, got frame ' + fired);
  // a short cough (100 ms) does not
  const d2 = new TalkOverDetector();
  let f2 = false;
  for (let t = 0; t < 100; t++) f2 = d2.feed(0.003 + 0.4 * her(t) + (t >= 50 && t < 55 ? 0.2 : 0), her(t)) || f2;
  assert.equal(f2, false);
  // echo cancellation working, quiet room: fires on a normal voice
  const d3 = new TalkOverDetector();
  let f3 = -1;
  for (let t = 0; t < 100; t++) if (d3.feed(0.003 + (t >= 50 ? 0.05 : 0), her(t)) && f3 < 0) f3 = t;
  assert.ok(f3 >= 65 && f3 <= 67, 'got ' + f3);
});

test('talk-over detector: delayed echo between syllables and a steady fan do not trigger', async () => {
  const { TalkOverDetector } = await import('../../src/receptionist/static/voice-core.js');
  // syllables: 200 ms on, 100 ms off; echo reaches the mic 80 ms late at 25% (what is left after echo cancelling)
  const outAt = (t) => (t >= 0 && (t % 15) < 10 ? 0.12 : 0);
  const d = new TalkOverDetector();
  let fired = -1;
  for (let t = 0; t < 500; t++) if (d.feed(0.003 + 0.25 * outAt(t - 4), outAt(t)) && fired < 0) fired = t;
  assert.equal(fired, -1, 'delayed echo fired at frame ' + fired);
  // a fan at 0.02 (above the minimum level) from the start, while she talks with pauses
  const d2 = new TalkOverDetector();
  let f2 = -1;
  for (let t = 0; t < 750; t++) {
    const o = (t % 100) < 70 ? outAt(t) : 0;
    if (d2.feed(0.02 + 0.25 * o, o) && f2 < 0) f2 = t;
  }
  assert.equal(f2, -1, 'fan fired at frame ' + f2);
});

test('talk-over detector: still hears a caller over a fan', async () => {
  const { TalkOverDetector } = await import('../../src/receptionist/static/voice-core.js');
  const d = new TalkOverDetector();
  let f = -1;
  // fan 0.02 for 2 s while she talks (echo cancelled), then the caller talks at 0.05 with 100 ms gaps every 400 ms
  for (let t = 0; t < 200; t++) {
    const caller = t >= 100 && ((t - 100) % 20) < 15 ? 0.05 : 0;
    if (d.feed(0.02 + caller, 0.1) && f < 0) f = t;
  }
  assert.ok(f > 100 && f < 125, 'got ' + f);
});
