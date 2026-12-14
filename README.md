# voice-receptionist

An AI receptionist for a clinic or salon. It greets the caller, answers FAQs from a small config file, collects
name + service + date/time, checks a booking calendar, books, confirms with a reference, and handles reschedule,
cancel and "talk to a human". In the browser it is a hands-free call with a natural neural voice (no keys, no
paid services), and it is ready for a phone line through a Twilio adapter.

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

Open the page and press **Start call** (Google Chrome or Edge). It works like a phone call: talk when it says
**Your turn**, pause, and she answers; talk over her and she stops. The keyboard button lets you type instead. **Listen to a sample call**
plays four scripted calls (booking, FAQs, a closed day with alternatives, handoff) through the real engine.

### How the call feels natural
| | |
|---|---|
| Voice | [Kokoro-82M](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) (Apache-2.0) runs in the browser through `kokoro-js` in a Web Worker. With WebGPU it uses the fp32 model (~325 MB, downloaded once and cached) and speaks 10x+ faster than real time; without a GPU it uses the 8-bit model (~92 MB) on the CPU, which is slower than real time, so it speaks in shorter chunks. Until it has loaded (or if it cannot), the best system voice is used. |
| Turn-taking | The browser's speech recognition runs continuously. About 1 s of silence after the last words ends the caller's turn (1.6 s if the words are not final yet). Nothing the caller says is dropped: words said while she talks or thinks are answered next, and words survive the recogniser restarting. |
| Small talk | "Hello", "how are you", "can you hear me", "are you a bot" and "thanks" get a natural answer (in code, keyless); mid-booking she answers and repeats her question. |
| Speakers (default) | The browser's speech recogniser hears her voice from laptop speakers and writes it down as the caller's, so it runs only on the caller's turn. While she talks, an echo-cancelled mic stream is watched for loudness only: a detector learns how loud her own echo and the room are, and when the caller talks over her for about a third of a second she stops at once (a quick "hm" does not stop her). If the caller then says nothing she says "Sorry, go ahead." Tapping the circle or pressing Space also stops her. |
| Headphones mode | The headphones button keeps the recogniser on while she talks; two or more words she is not saying stop her. |
| Recovery | Chrome's recogniser can go quiet or fail with "aborted" and no end event: it is restarted on any non-fatal error, and a watchdog replaces a session that is silent for 6 s. |
| Fillers and pauses | A short "Let me check." / "Mm-hm." / "Sure." while the answer is fetched (always before a diary lookup, sometimes otherwise, never twice in a row, never before a "sorry?"), and short pauses between sentences. Fillers are synthesised in advance so they play instantly. |
| Call feel | Ring tone, connect and hang-up tones, call timer, live caption of what you are saying, mute, end-of-call summary. |

Add `?debug` to the page address to see what the recogniser hears (each final chunk marked caller or echo) and each turn.

The page does not open the microphone itself; only the browser's speech recognition listens (in Chrome it uses
Google's speech service). The page stores no audio.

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
    uv run pytest -q        # 85 tests: booking rules, dates, parsers (fake model clients), whole calls, API, TwiML
    node --test tests/js    # call page logic: sentence chunks, fillers, echo / barge-in / talk-over rules, voice ranking
    uv run ruff check .
    uv run mypy src

The Twilio signature and TwiML are checked against the official `twilio` package (a dev dependency only).

More screenshots: [dark](docs/screenshots/demo-dark.png), [phone width](docs/screenshots/demo-phone.png).
Case study: [docs/case-study.md](docs/case-study.md).
