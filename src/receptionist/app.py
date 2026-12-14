"""HTTP API + the browser demo page.

  GET  /                         demo page (mic via the browser's Web Speech API, or typed text; scripted demo calls)
  POST /api/calls                start a call -> {id, reply}
  POST /api/calls/{id}/say       {"text": ...} -> {reply, stage, result}
  GET  /api/demo-calls           the scripted calls the demo page can play
  POST /twilio/voice, /twilio/gather   phone adapter (fails closed until TWILIO_AUTH_TOKEN is set)
  GET  /health
"""
from __future__ import annotations

import logging
import os
import secrets
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import booking, business
from .dialog import Call, Receptionist
from .nlu import NLU, AnthropicNLU, GeminiNLU, RuleNLU
from .telephony import TwilioAdapter

log = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parents[2]
STATIC = Path(__file__).resolve().parent / "static"
MAX_CALLS = 500
CALL_TTL_S = 30 * 60

DEMO_CALLS = [
    {"title": "Book a first visit", "lines": ["Hi, I'd like to book a first assessment", "next Tuesday",
                                              "the second one", "My name is Meera Iyer", "yes please"]},
    {"title": "Prices and parking", "lines": ["How much is a session?", "And where do I park?", "No, that's all, thanks"]},
    {"title": "Closed day", "lines": ["Can I book a sports massage on Sunday at 10am?", "the first one",
                                      "My name is Daniel Okafor", "yes"]},
    {"title": "Talk to a person", "lines": ["I have a question about my insurance claim", "Can I talk to a real person?"]},
]


class Say(BaseModel):
    text: str = Field(min_length=1, max_length=1000)


def build_nlu(biz: business.Business, env: dict[str, str] | os._Environ[str] = os.environ) -> NLU:
    kind = env.get("RECEPTIONIST_NLU", "rules")
    if kind == "anthropic":
        return AnthropicNLU(biz, model=env.get("RECEPTIONIST_MODEL", "claude-opus-5-5"))
    if kind == "gemini":
        key = env.get("GEMINI_API_KEY", "")
        if not key:
            raise SystemExit("RECEPTIONIST_NLU=gemini needs GEMINI_API_KEY")
        return GeminiNLU(biz, model=env.get("GEMINI_MODEL", "gemini-flash-lite-latest"), api_key=key)
    return RuleNLU(biz)


class Calls:
    """In-memory call sessions: bounded and expiring (one process; put them in Redis for several workers)."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._d: OrderedDict[str, tuple[float, Call]] = OrderedDict()
        self._lock = threading.Lock()
        self._clock = clock

    def add(self, call: Call) -> None:
        with self._lock:
            self._expire()
            self._d[call.id] = (self._clock(), call)
            while len(self._d) > MAX_CALLS:
                self._d.popitem(last=False)

    def get(self, cid: str) -> Call | None:
        with self._lock:
            self._expire()
            item = self._d.get(cid)
            if item is None:
                return None
            self._d[cid] = (self._clock(), item[1])
            self._d.move_to_end(cid)
            return item[1]

    def _expire(self) -> None:
        now = self._clock()
        for k in [k for k, (t, _) in self._d.items() if now - t > CALL_TTL_S]:
            del self._d[k]


def create_app(biz: business.Business | None = None, db_path: str | None = None, nlu: NLU | None = None,
               now: Callable[[], datetime] = lambda: datetime.now(UTC), twilio_token: str | None = None,
               public_base_url: str | None = None) -> FastAPI:
    biz = biz or business.load(os.environ.get("BUSINESS_CONFIG", ROOT / "config" / "clinic.json"))
    cal = booking.Calendar(booking.connect(db_path or os.environ.get("RECEPTIONIST_DB", "data/bookings.db")), biz)
    rec = Receptionist(biz, cal, nlu or build_nlu(biz))
    calls = Calls()
    token = os.environ.get("TWILIO_AUTH_TOKEN", "") if twilio_token is None else twilio_token
    base_url = (public_base_url or os.environ.get("PUBLIC_BASE_URL", "")).rstrip("/")
    phone = TwilioAdapter(token, gather_url="/twilio/gather", handoff_number=os.environ.get("HANDOFF_NUMBER", ""))
    app = FastAPI(title="voice-receptionist")
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.middleware("http")
    async def isolate(request: Request, call_next: Callable[[Request], Any]) -> Response:
        # Cross-origin isolation lets the in-browser voice model use several CPU threads (SharedArrayBuffer).
        # "credentialless" still allows the CDN script and model files, which are fetched without cookies.
        resp: Response = await call_next(request)
        if request.url.path == "/" or request.url.path.startswith("/static/"):
            resp.headers["Cross-Origin-Opener-Policy"] = "same-origin"
            resp.headers["Cross-Origin-Embedder-Policy"] = "credentialless"
        return resp

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC / "index.html")

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {"status": "ok", "business": biz.name, "nlu": rec.nlu.name}

    @app.get("/api/demo-calls")
    def demo_calls() -> list[dict[str, Any]]:
        return DEMO_CALLS

    @app.post("/api/calls")
    def start() -> dict[str, Any]:
        call = Call(secrets.token_urlsafe(12))
        calls.add(call)
        return {"id": call.id, "reply": rec.greet(call), "stage": call.stage}

    @app.post("/api/calls/{cid}/say")
    def say(cid: str, body: Say) -> dict[str, Any]:
        call = calls.get(cid)
        if call is None:
            raise HTTPException(404, "call not found or expired")
        reply = rec.reply(call, body.text, now())
        log.info("turn", extra={"call": cid[:6], "stage": call.stage})
        return {"reply": reply, "stage": call.stage, "result": call.result}

    # ---------------------------------------------------------------- phone (Twilio)
    async def _verified_form(request: Request) -> dict[str, str]:
        if not token or not base_url:
            raise HTTPException(503, "phone adapter not configured (TWILIO_AUTH_TOKEN, PUBLIC_BASE_URL)")
        form = {k: str(v) for k, v in (await request.form()).items()}
        url = base_url + request.url.path + (f"?{request.url.query}" if request.url.query else "")
        if not phone.verify(url, form, request.headers.get("x-twilio-signature")):
            raise HTTPException(403, "bad signature")
        return form

    @app.post("/twilio/voice")
    async def twilio_voice(request: Request) -> Response:
        form = await _verified_form(request)
        call = Call("tw-" + form.get("CallSid", secrets.token_hex(8))[:64])
        calls.add(call)
        return Response(phone.greeting(rec.greet(call)), media_type=phone.content_type)

    @app.post("/twilio/gather")
    async def twilio_gather(request: Request) -> Response:
        form = await _verified_form(request)
        call = calls.get("tw-" + form.get("CallSid", "")[:64])
        if call is None:
            return Response(phone.turn("Sorry, I lost track of this call. Please call again.", True, False),
                            media_type=phone.content_type)
        reply = rec.reply(call, form.get("SpeechResult", "") or "(silence)", now())
        return Response(phone.turn(reply, call.stage == "done", call.stage == "handoff"), media_type=phone.content_type)

    return app


def app_factory() -> FastAPI:
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"))
    return create_app()


def main() -> None:
    import uvicorn
    uvicorn.run(app_factory(), host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", "8000")))

