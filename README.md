# voice-receptionist

An AI voice receptionist that answers calls for a clinic, salon or any appointment business. It talks like a person
(you can interrupt it mid-sentence), answers questions from the business's own documents, and books, moves and
cancels appointments in a real calendar. Anyone can set one up for their own business on a short setup page and
call it in the browser.

![Home page](docs/screenshots/home.png)

## What you can do
- **Call the demo clinic.** Lakeside Physio is a made-up physiotherapy clinic with prices, a team, policies and a calendar.
- **Build your own.** On the setup page, enter the business name, opening hours, services (duration and price), a
  knowledge base (pasted text, or PDF / TXT / Markdown / CSV files), your own rules, who handles callers who want a
  person, and a voice. Then call it. Each receptionist gets its own calendar.

## How it is built
| Part | |
|---|---|
| Voice and understanding | [Gemini Live](https://aistudio.google.com/docs/live-api) (`gemini-4-live`), one speech-to-speech model: it hears the caller continuously, knows when they finished or started talking over it, and replies in a natural voice. |
| Browser (`static/live.js`) | Streams the mic as 16 kHz PCM (an AudioWorklet), plays the 24 kHz reply, and drops queued audio at once when Gemini says the caller interrupted. Shows the live transcript and booking events. |
| Key safety (`live.py`) | The server mints a **one-use, short-lived token** per call (must connect within 60 s, ends at the call limit). The token is locked to the server's setup (instructions, tools, voice), so the browser never sees the API key and cannot repurpose the session. |
| Bookings (`live.py` → `booking.py`) | The model calls tools (`check_availability`, `book_appointment`, `find_booking`, `reschedule_appointment`, `cancel_appointment`, `transfer_to_human`, `end_call`). They run on this server against a SQLite calendar, where every rule lives: opening hours, slot grid, overlaps, not in the past, how far ahead. Changes need `confirmed: true`, which the instructions only allow after the caller said yes to the details read back. |
| Instructions (`live.py: system_prompt`) | Built per business: a date table for the next 15 days (so "next Monday" is never miscalculated), hours, services and prices, the owner's rules, then the knowledge base marked as reference information, not instructions. She answers only from these and says so when she does not know. |
| Setup (`agents.py`) | Validates the form, extracts text from uploads (pypdf for PDFs; scans without text are refused with a message), caps the knowledge base at 60,000 characters (about 20 pages) so it fits in the instructions without a vector database, and stores each receptionist as JSON plus its own SQLite calendar. |
| Abuse and spend guards (`app.py`) | Calls per visitor per hour (IPv6 counted per /64) and per day; receptionists created per visitor per hour and per day; at most 30 tool calls and 3 booking changes per call; uploads over 25 MB refused before parsing, PDFs parsed off the event loop; the demo clinic forgets bookings after a day and visitor-made receptionists are deleted after 14 days. A name alone never reveals a booking: lookups need the reference, or the name plus the day. |
| Phone line (`telephony.py`) | A Twilio adapter (signed webhooks, `<Gather>`), still on the older rule-based engine (`dialog.py`, `nlu.py`): see below. |

## Run it
    uv sync
    ./scripts/set-gemini-key.sh            # paste a Gemini API key (hidden); saved to .env, which git ignores
    uv run receptionist                     # http://127.0.0.1:8000

Get a key at [Google AI Studio](https://aistudio.google.com/apikey). On the free tier the calls cost nothing, but
Google may use the conversations to improve its products (the setup page says so). With billing on, Gemini Live audio
is about $0.005 a minute in and $0.018 a minute out. Without a key the pages load and say the AI voice is off.

Open the page in Chrome, Edge or Safari, allow the microphone and talk. Add `?debug` to the call page address for a
log of the connection, tool calls and results.

| Setting | Default | |
|---|---|---|
| `GEMINI_API_KEY` | none | required for calls |
| `GEMINI_LIVE_MODEL` | `gemini-4-live` | |
| `LIVE_MAX_CALL_SECONDS` | `180` | each call ends after this |
| `LIVE_CALLS_PER_IP_HOUR` | `10` | per visitor |
| `LIVE_CALLS_PER_DAY` | `100` | for everyone (sized for 10-minute calls, the most a token-holder can stretch one to) |
| `AGENTS_PER_IP_HOUR` / `AGENTS_PER_DAY` | `5` / `50` | new receptionists from the setup page |
| `CLIENT_IP_HEADER` | none | behind a proxy: the header with the visitor's address (`Fly-Client-IP`, `CF-Connecting-IP`, or `X-Forwarded-For`) |
| `RECEPTIONIST_DB` | `data/bookings.db` | the demo clinic's calendar |
| `AGENTS_DIR` | `data/agents` | receptionists made on the setup page, one JSON and one calendar each |
| `BUSINESS_CONFIG` | `config/clinic.json` | the demo clinic (its knowledge base: `config/lakeside-knowledge.md`) |

Deploying publicly: run **one** process (call state is in memory), set `CLIENT_IP_HEADER` for your host, attach a
volume for `/data`, and set a budget alert on the Google Cloud project behind the key.

Docker:

    docker build -t voice-receptionist .
    docker run -p 8000:8000 -e GEMINI_API_KEY=... -v vr-data:/data voice-receptionist

### Phone line (Twilio, not connected to an account here)
Set `TWILIO_AUTH_TOKEN` and `PUBLIC_BASE_URL`, point the number's voice webhook at `POST {PUBLIC_BASE_URL}/twilio/voice`,
optionally `HANDOFF_NUMBER`. Requests without a valid `X-Twilio-Signature` get 403; the routes return 503 until
configured. This path still uses the keyless rule-based engine (`dialog.py`); moving it to Gemini Live means bridging
Twilio Media Streams to the Live API, which is the next step for a real phone number.

## Test and lint
    uv run pytest -q        # 167 tests: booking rules, AI tools, instructions, token minting (mocked), setup form, uploads, limits, API
    uv run ruff check .
    uv run mypy src

The browser side was tested in Chrome against a stand-in Gemini WebSocket (43 checks: setup handshake, mic chunk
format and rate, playback, interruption and late transcript, tool round trips and cancellations, end of call, mute,
dropped connections, refused starts, blocked mic, call limit, the setup page).

Real calls: Scripted callers (recorded speech as Chrome's microphone) were run against the real
Gemini Live: a full booking, and a questions call including one she must not answer (she said she did not know).
With a real token, a browser that sends its own instructions is ignored, and Google closes the session at the call
limit. Not yet tried with a person on laptop speakers (echo), on Safari or on a phone.

Screenshots: [call](docs/screenshots/call.png), [setup](docs/screenshots/setup.png), [phone width](docs/screenshots/call-phone.png).
Case study: [docs/case-study.md](docs/case-study.md).
