"""HTTP API + the web pages.

  GET  /, /setup, /call          home (try the demo or build your own), the setup questionnaire, the call page
  GET  /api/agents/{id}          a receptionist's public details (name, hours, services)
  POST /api/agents               create one from the setup form (multipart: "draft" JSON + "files")
  POST /api/agents/{id}/calls    start an AI voice call -> one-use Gemini Live token + setup (rate limited)
  POST /api/live/{call}/tool     run one of the model's tool calls (check, book, move, cancel) against the calendar
  POST /api/calls                (rule-based fallback, no AI) start a text call -> {id, reply}
  POST /api/calls/{id}/say       {"text": ...} -> {reply, stage, result}
  GET  /api/demo-calls           the scripted calls the demo page can play
  POST /twilio/voice, /twilio/gather   phone adapter (fails closed until TWILIO_AUTH_TOKEN is set)
  GET  /health
"""
from __future__ import annotations

import ipaddress
import logging
import os
import secrets
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Any

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from . import business, live
from .agents import BUILTIN_ID, MAX_FILE_BYTES, AgentDraft, AgentStore, UploadError, extract_text, hours_summary
from .dialog import Call, Receptionist
from .nlu import NLU, AnthropicNLU, GeminiNLU, RuleNLU
from .telephony import TwilioAdapter

log = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parents[2]
STATIC = Path(__file__).resolve().parent / "static"
MAX_CALLS = 500
CALL_TTL_S = 30 * 60
MAX_TOOLS_PER_CALL = 30          # a demo call can't be used to flood the calendar through the tool endpoint
MAX_CHANGES_PER_CALL = 3         # bookings, moves and cancellations per call
MAX_UPLOAD_BYTES = 26 * 1024 * 1024
DEMO_BOOKINGS_KEEP_S = 24 * 3600   # the public demo clinic forgets bookings a day after they were made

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


class ToolCall(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    args: dict[str, Any] = {}


class Limits:
    """Spending guards for a public demo: calls per visitor per hour, and calls per day for everyone."""

    def __init__(self, per_ip_hour: int, per_day: int, clock: Callable[[], float] = time.time, what: str = "demo calls") -> None:
        self.per_ip_hour, self.per_day, self._clock, self.what = per_ip_hour, per_day, clock, what
        self._ip: dict[str, list[float]] = {}
        self._day: list[float] = []
        self._lock = threading.Lock()

    def take(self, ip: str) -> str | None:
        """None if a call may start (and counts it), else the reason it may not."""
        now = self._clock()
        with self._lock:
            self._day = [t for t in self._day if now - t < 86_400]
            mine = [t for t in self._ip.get(ip, []) if now - t < 3_600]
            if len(self._day) >= self.per_day:
                return f"The demo has reached today's limit of {self.what}. Please try again tomorrow."
            if len(mine) >= self.per_ip_hour:
                return f"You have used your {self.per_ip_hour} {self.what} for this hour. Please try again later."
            mine.append(now)
            self._ip[ip] = mine
            self._day.append(now)
            if len(self._ip) > 10_000:
                self._ip = {k: v for k, v in self._ip.items() if v and now - v[-1] < 3_600}
            return None


class LiveCall(BaseModel):
    agent: str
    started: float
    ended: bool = False
    result: dict[str, Any] = {}
    tools: int = 0
    changes: int = 0


def client_ip(request: Request, header: str = "") -> str:
    """The visitor's address for rate limits. Behind a proxy every request comes from the proxy, so set
    CLIENT_IP_HEADER to the header your host sets (Fly-Client-IP, CF-Connecting-IP, or X-Forwarded-For, of which the
    last entry is the one your proxy added). IPv6 visitors are counted per /64, since one person holds a whole /64."""
    ip = ""
    if header:
        values = [v.strip() for v in request.headers.get(header, "").split(",") if v.strip()]
        ip = values[-1] if values else ""
    ip = ip or (request.client.host if request.client else "unknown")
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return ip
    return str(ipaddress.ip_network(f"{addr}/64", strict=False)) if addr.version == 6 else str(addr)


def load_env(path: Path) -> None:
    """KEY=value lines from a local .env into the environment (existing variables win). Values are never logged."""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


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
               public_base_url: str | None = None, gemini_key: str | None = None, agents_dir: Path | None = None,
               http: Any = None, limits: Limits | None = None, agent_limits: Limits | None = None) -> FastAPI:
    biz = biz or business.load(os.environ.get("BUSINESS_CONFIG", ROOT / "config" / "clinic.json"))
    db = db_path or os.environ.get("RECEPTIONIST_DB", "data/bookings.db")
    store = AgentStore(agents_dir or Path(os.environ.get("AGENTS_DIR", "data/agents")), biz, db)
    cal = store.calendar(BUILTIN_ID, biz)
    key = os.environ.get("GEMINI_API_KEY", "") if gemini_key is None else gemini_key
    model = os.environ.get("GEMINI_LIVE_MODEL", live.DEFAULT_MODEL)
    call_seconds = int(os.environ.get("LIVE_MAX_CALL_SECONDS", "180"))
    # calls can last up to ~10 minutes if someone bypasses the page, so size the daily cap for that
    limits = limits or Limits(int(os.environ.get("LIVE_CALLS_PER_IP_HOUR", "10")), int(os.environ.get("LIVE_CALLS_PER_DAY", "100")))
    agent_limits = agent_limits or Limits(int(os.environ.get("AGENTS_PER_IP_HOUR", "5")), int(os.environ.get("AGENTS_PER_DAY", "50")),
                                   what="new receptionists")
    ip_header = os.environ.get("CLIENT_IP_HEADER", "")
    live_calls: OrderedDict[str, LiveCall] = OrderedDict()
    rec = Receptionist(biz, cal, nlu or build_nlu(biz))
    calls = Calls()
    token = os.environ.get("TWILIO_AUTH_TOKEN", "") if twilio_token is None else twilio_token
    base_url = (public_base_url or os.environ.get("PUBLIC_BASE_URL", "")).rstrip("/")
    phone = TwilioAdapter(token, gather_url="/twilio/gather", handoff_number=os.environ.get("HANDOFF_NUMBER", ""))
    app = FastAPI(title="voice-receptionist")
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.middleware("http")
    async def upload_size(request: Request, call_next: Callable[[Request], Any]) -> Any:
        # refuse oversized uploads before the form is parsed (parsing would spool the whole body to disk first)
        if request.method == "POST" and request.url.path == "/api/agents":
            length = request.headers.get("content-length", "")
            if not length.isdigit():
                return JSONResponse({"detail": "Upload size unknown."}, status_code=411)
            if int(length) > MAX_UPLOAD_BYTES:
                return JSONResponse({"detail": "The upload is too large (25 MB at most)."}, status_code=413)
        response = await call_next(request)
        if request.method == "GET" and (request.url.path.startswith("/static/") or request.url.path in ("/", "/setup", "/call")):
            # the pages and their files change together: make browsers check for a newer copy every time (they still
            # get a quick "not modified" when nothing changed), so an old stylesheet is never mixed with a new page
            response.headers["Cache-Control"] = "no-cache"
        return response

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC / "index.html")

    @app.get("/setup")
    def setup_page() -> FileResponse:
        return FileResponse(STATIC / "setup.html")

    @app.get("/call")
    def call_page() -> FileResponse:
        return FileResponse(STATIC / "call.html")

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {"status": "ok", "business": biz.name, "voice_ai": bool(key), "model": model if key else None}

    # ---------------------------------------------------------------- AI receptionists
    def _agent(aid: str) -> business.Business:
        found = store.get(aid)
        if found is None:
            raise HTTPException(404, "receptionist not found")
        return found

    @app.get("/api/agents/{aid}")
    def agent_info(aid: str) -> dict[str, Any]:
        a = _agent(aid)
        return {"id": aid, "name": a.name, "about": a.about, "timezone": a.timezone, "can_book": a.can_book, "voice": a.voice,
                "hours": hours_summary(a), "services": [{"name": s.name, "minutes": s.minutes, "price": s.price} for s in a.services],
                "knowledge_chars": len(a.knowledge), "demo": aid == BUILTIN_ID, "max_call_seconds": call_seconds}

    @app.post("/api/agents", status_code=201)
    async def create_agent(request: Request, draft: Annotated[str, Form(max_length=80_000)],
                           files: Annotated[list[UploadFile] | None, File()] = None) -> dict[str, str]:
        files = files or []
        if len(files) > 5:
            raise HTTPException(422, "Upload at most 5 files.")
        try:
            d = AgentDraft.model_validate_json(draft)
            why = agent_limits.take(client_ip(request, ip_header))
            if why:
                raise HTTPException(429, why)
            texts = []
            for f in files:   # PDF parsing is CPU-bound: keep it off the event loop so live calls are not held up
                text = await run_in_threadpool(extract_text, f.filename or "file", await f.read(MAX_FILE_BYTES + 1))
                texts.append(f"# From {f.filename}\n{text}")
            new = d.to_business("\n\n".join(texts))
        except UploadError as ex:
            raise HTTPException(422, str(ex)) from ex
        except ValidationError as ex:
            first = ex.errors()[0]
            where = ".".join(str(x) for x in first.get("loc", ()))
            raise HTTPException(422, f"Please check {where or 'the form'}: {first.get('msg', 'invalid')}") from ex
        try:
            aid = store.create(new)
        except UploadError as ex:
            raise HTTPException(503, str(ex)) from ex
        log.info("agent created", extra={"agent": aid[:6]})
        return {"id": aid}

    @app.post("/api/agents/{aid}/calls")
    def start_live(aid: str, request: Request) -> dict[str, Any]:
        a = _agent(aid)
        if not key:
            raise HTTPException(503, "The AI voice is not set up on this server yet (no Gemini API key).")
        why = limits.take(client_ip(request, ip_header))
        if why:
            raise HTTPException(429, why)
        started = now()
        if aid == BUILTIN_ID:
            store.calendar(aid, a).purge_created_before(started - timedelta(seconds=DEMO_BOOKINGS_KEEP_S))
        setup = live.setup_message(a, started, model)
        try:
            tok = live.mint_token(key, setup, started, call_seconds, http=http)
        except live.TokenError as ex:
            log.warning("token failed: %s", ex)
            raise HTTPException(502, "Could not start the AI voice. Please try again in a moment.") from ex
        cid = secrets.token_urlsafe(12)
        live_calls[cid] = LiveCall(agent=aid, started=time.time())
        while len(live_calls) > MAX_CALLS:
            live_calls.popitem(last=False)
        # the token carries the whole setup and Google applies that one (checked with a real token: a different
        # setup from the browser is ignored), so the browser only names the model: instructions, the owner's rules
        # and documents never reach the caller's browser
        return {"call": cid, "token": tok, "ws_url": live.WS_URL, "setup": {"model": setup["model"]}, "greet": live.GREET,
                "max_call_seconds": call_seconds}

    @app.post("/api/live/{cid}/tool")
    def live_tool(cid: str, body: ToolCall) -> dict[str, Any]:
        c = live_calls.get(cid)
        if c is None or c.ended or time.time() - c.started > call_seconds + 120:
            raise HTTPException(404, "call not found or over")
        a = _agent(c.agent)
        c.tools += 1
        change = body.name in ("book_appointment", "reschedule_appointment", "cancel_appointment") and body.args.get("confirmed") is True
        if c.tools > MAX_TOOLS_PER_CALL or (change and c.changes >= MAX_CHANGES_PER_CALL):
            return {"result": {"ok": False, "error": "This demo call has reached its limit of booking actions. Offer to pass the caller to the team."}}
        out = live.ToolRunner(a, store.calendar(c.agent, a)).run(body.name, body.args, now())
        if change and out.get("ok"):
            c.changes += 1
        if body.name in ("transfer_to_human", "end_call"):
            c.ended = True
            c.result = {"action": "handoff" if body.name == "transfer_to_human" else "ended"}
        elif out.get("booked") or out.get("moved") or out.get("cancelled"):
            c.result = out
        log.info("tool", extra={"call": cid[:6], "tool": body.name, "ok": out.get("ok")})
        return {"result": out}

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
    load_env(ROOT / ".env")
    return create_app()


def main() -> None:
    import uvicorn
    uvicorn.run(app_factory(), host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", "8000")))

