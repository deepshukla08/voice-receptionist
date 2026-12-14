# Case study: an AI receptionist that cannot double-book

## The problem
Small clinics and salons lose bookings to missed calls, and a receptionist spends much of the day on the same
questions: prices, opening hours, parking, "can I move my appointment". A voice bot that improvises is risky: it
can promise a slot that is taken or a price that is wrong.

## What I built
A receptionist that answers FAQs, books, reschedules and cancels appointments and hands over to a person, through
a hands-free browser call (natural Kokoro voice running on the device, barge-in, short fillers while it looks
things up) or a phone line (a Twilio adapter, ready but not connected to an
account).

## How it works
- A state machine (`dialog.py`) runs each call: it asks for what is missing (service, day, time, name or booking
  reference), reads back the details, and acts only after a "yes".
- Understanding the caller is a separate layer with one interface: a keyless rule parser (dates such as
  "next Tuesday" or "14 Dec", times such as "3pm", names in any script, references read letter by letter), or
  Claude / Gemini returning JSON that code validates. A failed model call falls back to the rules.
- Every rule is code (`booking.py`): opening hours per weekday, a 15-minute grid, no overlaps, nothing in the
  past or more than 60 days ahead. A booking is written in one SQLite write transaction that checks the rules
  again, so a slot taken between the question and the "yes" is caught and the caller hears the nearest free times.
- Booking references use 22 easy-to-hear characters (no 0/O, 1/I, 5/S ...) and always mix letters and digits.
- The phone adapter emits TwiML and verifies Twilio's request signature; both are tested against the official
  `twilio` library.

## Numbers (from the repository)
| | |
|---|---|
| Automated tests | 69 (pytest), all offline: fake model clients, in-memory calendar, fixed clock |
| Application code | about 1,200 lines (Python, JavaScript, CSS) |
| Runtime dependencies | 6 (FastAPI, uvicorn, pydantic, anthropic, httpx, python-multipart) |
| Demo scripts | 4, each checked by a test to end in a booking or a handoff |

## What I verified, and what I did not
Verified: the test suite, lint and strict type checks, and the demo page in headless Chromium (scripted calls in
light and dark mode and at 390 px wide). Not verified: live speech recognition (the headless browser has none), a
real Claude or Gemini key, and a real Twilio number.
