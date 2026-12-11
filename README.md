# voice-receptionist

An AI receptionist for a clinic or salon. It greets the caller, answers FAQs from a small config file, collects
name + service + date/time, checks a booking calendar, books, confirms with a reference, and handles reschedule,
cancel and "talk to a human". It runs in the browser (speech in and out with the Web Speech API, no keys) and is
ready for a phone line through a Twilio adapter.

![Demo page](docs/screenshots/demo-light.png)

## How it is built
| File | |
|---|---|
| `config/clinic.json` | business name, time zone, opening hours, services (duration, spoken aliases), FAQ answers |
| `src/receptionist/booking.py` | SQLite calendar and every booking rule (hours, 15-minute grid, overlaps, past, 60 days ahead) |
| `src/receptionist/dialog.py` | the conversation state machine; it writes every sentence the receptionist says |
| `src/receptionist/nlu.py` | understanding the caller: `RuleNLU` (keyless), `AnthropicNLU`, `GeminiNLU`, one interface |
| `src/receptionist/dates.py` | "next Tuesday", "14 Dec", "half past three" style parsing for the rule parser |
| `src/receptionist/telephony.py` | `PhoneAdapter` interface + `TwilioAdapter` (TwiML, X-Twilio-Signature check) |
| `src/receptionist/app.py` | FastAPI: demo page, `/api/calls`, `/twilio/voice`, `/twilio/gather`, `/health` |

The design choice that matters: **the model only extracts fields** (intent, name, service, date, time, reference)
as JSON that code validates. Availability, prices, policies and every reply come from code and the config, so the
receptionist cannot invent a free slot or a price. If a model call fails or returns junk, the rule parser handles
the turn instead.

## Run it
    uv sync
    uv run receptionist                      # http://127.0.0.1:8000, keyless (rule parser)

Open the page, press **Start a call** and hold **Hold to talk** (Chrome/Edge), or type. **Demo mode** plays four
scripted calls (booking, FAQs, a closed day with alternatives, handoff) through the real engine.

With a model: `RECEPTIONIST_NLU=anthropic` (default model `claude-opus-5-5`, set `RECEPTIONIST_MODEL` to change;
credentials: `ant auth login` or `ANTHROPIC_API_KEY`) or `RECEPTIONIST_NLU=gemini` with `GEMINI_API_KEY`.
See `.env.example`.

Docker:

    docker build -t voice-receptionist .
    docker run -p 8000:8000 -v vr-data:/data voice-receptionist

### Phone line (Twilio, not connected to an account here)
Set `TWILIO_AUTH_TOKEN` and `PUBLIC_BASE_URL` (the https address Twilio calls), point the number's voice webhook
at `POST {PUBLIC_BASE_URL}/twilio/voice`, optionally `HANDOFF_NUMBER` for the human handoff. Each turn is a
`<Gather input="speech">`; requests without a valid `X-Twilio-Signature` get 403, and the routes return 503 until
configured. Call state is in memory (one process); use Redis for several workers.

## Test and lint
    uv run pytest -q        # 69 tests: booking rules, dates, parsers (fake model clients), whole calls, API, TwiML
    uv run ruff check .
    uv run mypy src

The Twilio signature and TwiML are checked against the official `twilio` package (a dev dependency only).

More screenshots: [dark](docs/screenshots/demo-dark.png), [phone width](docs/screenshots/demo-phone.png).
Case study: [docs/case-study.md](docs/case-study.md).
