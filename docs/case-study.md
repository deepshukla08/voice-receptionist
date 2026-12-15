# Case study: an AI voice receptionist that cannot double-book

## The problem
Small clinics and salons lose bookings to missed calls, and a receptionist spends much of the day on the same
questions: prices, opening hours, parking, "can I move my appointment". A voice bot that improvises is risky: it can
promise a slot that is taken or a price that is wrong.

## What I built
An AI receptionist you talk to in the browser like a phone call. It answers questions from the business's own
documents, books, moves and cancels appointments in a real calendar, and passes callers to a person. A setup page
turns any appointment business into a receptionist in a few minutes: hours, services and prices, a knowledge base
(text or PDF/TXT/Markdown/CSV files), the owner's rules and a voice.

## How it works
- **Voice:** Google Gemini Live (`gemini-4-live`), one speech-to-speech model. It hears the caller continuously,
  notices when they start talking over it and stops at once, and understands Indian English and Hinglish.
- **The key stays on the server:** each call gets a one-use token, locked to the server's instructions and tools.
  Checked with a real token: a browser that sends its own instructions is ignored, and Google ends the session at
  the call limit (here 3 minutes plus 30 seconds).
- **The model never decides availability:** it calls tools (check, book, find, move, cancel) that run on the
  server against a SQLite calendar where every rule is code: opening hours, a 15-minute grid, no overlaps, nothing in
  the past or more than 60 days ahead. Changes need an explicit confirmation flag that the instructions allow only
  after the caller said yes to the details read back.
- **Only what it knows:** answers come from the business details and the uploaded documents, which sit in the
  instructions behind a random per-call delimiter and are marked as information, not instructions.
- **Safe to leave public:** limits per visitor and per day for calls and new receptionists, caps on booking
  actions per call, upload size checks before parsing, and automatic clean-up of demo data.

## Numbers (from the repository)
| | |
|---|---|
| Automated tests | 167 (pytest), offline: mocked Gemini token service, in-memory and temporary calendars, fixed clock |
| Browser checks | 43, in Chrome against a stand-in Gemini WebSocket |
| Real calls | scripted callers (recorded speech as the microphone) against the real Gemini Live: a booking and a questions call |
| Application code | about 2,600 lines (Python, JavaScript, HTML, CSS) |
| Runtime dependencies | 7 (FastAPI, uvicorn, pydantic, anthropic, httpx, python-multipart, pypdf) |

## What the real calls caught that tests did not
- A goodbye cut off mid-word: a blocking "end call" tool freezes the model until it gets an answer. The end and
  transfer tools are now non-blocking.
- With a misheard time and an early "yes", the model once booked a time the caller had not chosen. The
  instructions now forbid choosing for the caller and require a full read-back; the repeat test asked again instead.
- Transcripts of the caller arrive after the reply starts; the page now places them above the reply.

## What I verified, and what I did not
Verified: the test suites, lint and strict type checks, the pages in Chrome (light, dark, 390 px wide), and real
Gemini Live calls with recorded speech. Not verified: echo on laptop speakers with a person (it relies on the
browser's echo cancellation), Safari and phones with a real microphone, and a real phone number (the Twilio adapter
still uses the older rule-based engine).
