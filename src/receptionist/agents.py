"""Receptionists: the built-in demo (Lakeside Physio) plus the ones visitors create on the setup page.

Each agent is one JSON file (a business.Business) with its own booking calendar (SQLite), under data/agents/.
Uploaded documents become plain text in the agent's knowledge base; nothing else from the upload is kept.
"""
from __future__ import annotations

import io
import re
import secrets
import threading
import time as time_
from datetime import time
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, Field, field_validator

from . import booking
from .business import DAYS, Business, Service
from .live import VOICES

BUILTIN_ID = "lakeside"
MAX_AGENTS = 500
MAX_KNOWLEDGE = 60_000          # characters: about 20 pages; it all goes into the model's instructions
MAX_FILE_BYTES = 5 * 1024 * 1024
TEXT_TYPES = (".txt", ".md", ".csv")
_ID = re.compile(r"[A-Za-z0-9_-]{6,32}")
AGENT_TTL_DAYS = 14             # receptionists made on the public demo are deleted after this


class UploadError(ValueError):
    """Bad upload or form; the message is shown to the person on the setup page."""


class ServiceIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    minutes: int = Field(ge=5, le=480)
    price: str = Field(default="", max_length=60)


class AgentDraft(BaseModel):
    """What the setup page sends."""
    name: str = Field(min_length=1, max_length=80)
    about: str = Field(default="", max_length=300)
    timezone: str = "Asia/Kolkata"
    hours: dict[str, tuple[time, time] | None]
    services: list[ServiceIn] = Field(min_length=1, max_length=12)
    knowledge: str = Field(default="", max_length=MAX_KNOWLEDGE)
    rules: str = Field(default="", max_length=2_000)
    handoff: str = Field(default="", max_length=200)
    voice: str = "Kore"
    can_book: bool = True

    @field_validator("timezone")
    @classmethod
    def _tz(cls, v: str) -> str:
        try:
            ZoneInfo(v)
        except (ZoneInfoNotFoundError, ValueError) as ex:
            raise ValueError("unknown time zone") from ex
        return v

    @field_validator("voice")
    @classmethod
    def _voice(cls, v: str) -> str:
        if v not in VOICES:
            raise ValueError("unknown voice")
        return v

    def to_business(self, extra_knowledge: str = "") -> Business:
        services, used = [], set()
        for s in self.services:
            sid = re.sub(r"[^a-z0-9]+", "-", s.name.lower()).strip("-")[:30] or "service"
            base, n = sid, 2
            while sid in used:
                sid, n = f"{base}-{n}", n + 1
            used.add(sid)
            services.append(Service(id=sid, name=s.name.strip(), minutes=s.minutes, price=s.price.strip()))
        knowledge = "\n\n".join(p for p in (self.knowledge.strip(), extra_knowledge.strip()) if p)
        if len(knowledge) > MAX_KNOWLEDGE:
            raise UploadError(f"The knowledge base is too long ({len(knowledge):,} characters). The limit is {MAX_KNOWLEDGE:,}, "
                              "about 20 pages: keep the parts callers ask about.")
        return Business(name=self.name.strip(), about=self.about.strip(), timezone=self.timezone, hours=self.hours,
                        services=services, knowledge=knowledge, rules=self.rules.strip(), handoff=self.handoff.strip(),
                        voice=self.voice, can_book=self.can_book)


def extract_text(filename: str, data: bytes, limit: int = MAX_KNOWLEDGE + 1) -> str:
    """Plain text from an uploaded .txt/.md/.csv/.pdf file. PDFs stop being read once `limit` characters are found
    (the caller refuses more than that anyway). Run it off the event loop: PDF parsing is CPU-bound."""
    if len(data) > MAX_FILE_BYTES:
        raise UploadError(f"{filename} is larger than 5 MB.")
    low = filename.lower()
    if low.endswith(TEXT_TYPES):
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError:
            return data.decode("latin-1")
    if low.endswith(".pdf"):
        from pypdf import PdfReader
        parts: list[str] = []
        try:
            reader = PdfReader(io.BytesIO(data))
            for page in reader.pages[:100]:
                parts.append(page.extract_text() or "")
                if sum(map(len, parts)) > limit:
                    break
        except Exception as ex:  # pypdf raises many exception types on hostile or broken files
            raise UploadError(f"Could not read {filename} as a PDF.") from ex
        text = "\n".join(parts)
        if not text.strip():
            raise UploadError(f"{filename} has no text in it (it may be a scan). Paste the text instead.")
        return text
    raise UploadError(f"{filename}: upload .txt, .md, .csv or .pdf files.")


class AgentStore:
    def __init__(self, root: Path, builtin: Business, builtin_db: str) -> None:
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self._builtin, self._builtin_db = builtin, builtin_db
        self._cals: dict[str, booking.Calendar] = {}
        self._lock = threading.Lock()

    def get(self, aid: str) -> Business | None:
        if aid == BUILTIN_ID:
            return self._builtin
        if not _ID.fullmatch(aid):
            return None
        path = self.root / f"{aid}.json"
        if not path.is_file():
            return None
        return Business.model_validate_json(path.read_text(encoding="utf-8"))

    def create(self, biz: Business) -> str:
        with self._lock:
            self._expire()
            if sum(1 for _ in self.root.glob("*.json")) >= MAX_AGENTS:
                raise UploadError("This demo has reached its limit of receptionists. Please try again later.")
            aid = secrets.token_urlsafe(9)
            (self.root / f"{aid}.json").write_text(biz.model_dump_json(indent=2), encoding="utf-8")
        return aid

    def _expire(self) -> None:
        """Delete receptionists (and their calendars) older than AGENT_TTL_DAYS."""
        cutoff = time_.time() - AGENT_TTL_DAYS * 86_400
        for path in self.root.glob("*.json"):
            if path.stat().st_mtime < cutoff:
                aid = path.stem
                cal = self._cals.pop(aid, None)
                if cal is not None:
                    cal.con.close()
                path.unlink(missing_ok=True)
                for extra in self.root.glob(f"{aid}.db*"):
                    extra.unlink(missing_ok=True)

    def calendar(self, aid: str, biz: Business) -> booking.Calendar:
        with self._lock:
            cal = self._cals.get(aid)
            if cal is None:
                db = self._builtin_db if aid == BUILTIN_ID else str(self.root / f"{aid}.db")
                cal = self._cals[aid] = booking.Calendar(booking.connect(db), biz)
            return cal


def hours_summary(biz: Business) -> list[dict[str, str]]:
    names = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
    return [{"day": n, "hours": f"{s[0]:%H:%M} to {s[1]:%H:%M}" if s else "Closed"}
            for n, s in zip(names, (biz.hours[d] for d in DAYS), strict=True)]
