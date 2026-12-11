"""The business the receptionist answers for: hours, services and FAQs from a JSON file (config/clinic.json)."""
from __future__ import annotations

import json
import re
from datetime import time
from pathlib import Path
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field, field_validator

DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")


class Service(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9_-]{1,40}$")
    name: str
    minutes: int = Field(ge=5, le=480)
    aliases: list[str] = []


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

    def match_service(self, text: str) -> Service | None:
        t = text.lower()
        for s in self.services:  # longest alias first, so "sports massage" beats "session"
            for a in sorted([s.name, *s.aliases], key=len, reverse=True):
                if _has(t, a):
                    return s
        return None

    def faq(self, text: str) -> str | None:
        t = text.lower()
        return next((f.answer for f in self.faqs if any(_has(t, k) for k in f.keywords)), None)


def _has(text: str, phrase: str) -> bool:
    """Whole-word match, plural 's' allowed: 'cost' matches 'costs' but not 'Costa'."""
    return re.search(rf"(?<!\w){re.escape(phrase.lower())}s?(?!\w)", text) is not None


def load(path: str | Path) -> Business:
    return Business.model_validate(json.loads(Path(path).read_text(encoding="utf-8")))
