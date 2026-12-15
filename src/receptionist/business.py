"""The business the receptionist answers for: hours, services and FAQs from a JSON file (config/clinic.json)."""
from __future__ import annotations

import json
import re
from datetime import time
from difflib import SequenceMatcher
from pathlib import Path
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field, field_validator

DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")


class Service(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9_-]{1,40}$")
    name: str
    minutes: int = Field(ge=5, le=480)
    aliases: list[str] = []
    price: str = Field(default="", max_length=60)      # as the business writes it: "1,500 rupees", "from $40"


class Faq(BaseModel):
    keywords: list[str] = Field(min_length=1)
    answer: str = Field(min_length=1, max_length=400)


class Business(BaseModel):
    name: str
    timezone: str = "UTC"
    slot_minutes: int = Field(default=15, ge=5, le=120)
    book_days_ahead: int = Field(default=60, ge=1, le=365)
    hours: dict[str, tuple[time, time] | None]
    services: list[Service] = Field(min_length=1)
    faqs: list[Faq] = []
    # used by the AI voice agent (Gemini Live); the rule-based phone fallback ignores them
    about: str = Field(default="", max_length=300)       # what the business does, in one line
    knowledge: str = Field(default="", max_length=60_000)  # the owner's knowledge base, as plain text
    rules: str = Field(default="", max_length=2_000)     # owner's own instructions ("never discuss refunds")
    handoff: str = Field(default="", max_length=200)     # how a caller reaches a person
    voice: str = Field(default="Kore", pattern=r"^[A-Za-z]{2,30}$")
    can_book: bool = True                                 # book / move / cancel appointments; else questions only

    @field_validator("hours")
    @classmethod
    def _week(cls, v: dict[str, tuple[time, time] | None]) -> dict[str, tuple[time, time] | None]:
        if set(v) != set(DAYS):
            raise ValueError("hours needs exactly mon..sun")
        for day, span in v.items():
            if span and span[0] >= span[1]:
                raise ValueError(f"{day}: opening must be before closing")
        return v

    @property
    def tz(self) -> ZoneInfo:
        return ZoneInfo(self.timezone)

    def service(self, sid: str | None) -> Service | None:
        return next((s for s in self.services if s.id == sid), None)

    def match_service(self, text: str, loose: bool = False) -> Service | None:
        """Exact name/alias first. With loose (we asked which service, or the caller is booking), also accept one
        word that belongs to a single service, spelled exactly or nearly: speech-to-text often garbles the other word
        ("sports match" -> sports massage, "massag" -> massage, "assesment" -> first assessment)."""
        t = text.lower()
        for s in self.services:  # longest alias first, so "sports massage" beats "session"
            for a in sorted([s.name, *s.aliases], key=len, reverse=True):
                if _has(t, a):
                    return s
        if not loose:
            return None
        owners: dict[str, set[str]] = {}
        for s in self.services:
            for a in [s.name, *s.aliases]:
                for w in re.findall(r"[a-z]+", a.lower()):
                    owners.setdefault(w, set()).add(s.id)
        keys = {w: next(iter(ids)) for w, ids in owners.items() if len(ids) == 1 and len(w) >= 5 and w not in _VAGUE}
        hits: set[str] = set()
        for word in re.findall(r"[a-z]+", t):
            if len(word) < 5 or word in _VAGUE:
                continue
            for k, sid in keys.items():
                if word == k or word.rstrip("s") == k or SequenceMatcher(None, word, k).ratio() >= 0.85:
                    hits.add(sid)
        return self.service(hits.pop()) if len(hits) == 1 else None

    def faq(self, text: str) -> str | None:
        t = text.lower()
        return next((f.answer for f in self.faqs if any(_has(t, k) for k in f.keywords)), None)


# words too common in ordinary speech to pick a service on their own ("first thing Monday", "a new time")
_VAGUE = frozenset({"first", "visit", "patient", "appointment", "session", "treatment", "please", "would", "there",
                    "about", "thing", "today", "after", "later"})


def _has(text: str, phrase: str) -> bool:
    """Whole-word match, plural 's' allowed: 'cost' matches 'costs' but not 'Costa'."""
    return re.search(rf"(?<!\w){re.escape(phrase.lower())}s?(?!\w)", text) is not None


def load(path: str | Path) -> Business:
    """A business config; "knowledge_file" (next to it) fills the knowledge base from a text/markdown file."""
    path = Path(path)
    data = json.loads(path.read_text(encoding="utf-8"))
    kb = data.pop("knowledge_file", None)
    if kb:
        data["knowledge"] = (path.parent / kb).read_text(encoding="utf-8")
    return Business.model_validate(data)
