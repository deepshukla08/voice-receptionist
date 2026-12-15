"""The booking calendar (SQLite). Every rule lives here, in code: opening hours, slot grid, no overlaps, not in the
past, not too far ahead. The language model never decides whether a time is free."""
from __future__ import annotations

import secrets
import sqlite3
import string
import threading
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path

from .business import DAYS, Business, Service

SCHEMA = """
CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY, ref TEXT NOT NULL UNIQUE, name TEXT NOT NULL, phone TEXT, service TEXT NOT NULL,
  start TEXT NOT NULL, end TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','cancelled')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_appt_start ON appointments(status, start);
"""


REF_ALPHABET = "ACDEFHJKMNPRTUVWXY3479"   # no 0/O, 1/I/L, 2/Z, 5/S, 6/G, 8/B: easy to read out and hear back
REF_LEN = 6


def new_ref() -> str:
    """A booking reference with at least one letter and one digit, so it never looks like a phone number or a date."""
    while True:
        ref = "".join(secrets.choice(REF_ALPHABET) for _ in range(REF_LEN))
        if any(c in string.digits for c in ref) and any(c in string.ascii_uppercase for c in ref):
            return ref


class BookingError(Exception):
    """A rule says no. The message is safe to read out to the caller."""


@dataclass(frozen=True)
class Appointment:
    ref: str
    name: str
    service: str
    start: datetime
    end: datetime
    status: str


def connect(path: str | Path) -> sqlite3.Connection:
    if str(path) != ":memory:":
        Path(path).parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(path, isolation_level=None, check_same_thread=False, timeout=30)
    con.row_factory = sqlite3.Row
    con.executescript(SCHEMA)
    return con


def _row(r: sqlite3.Row) -> Appointment:
    return Appointment(r["ref"], r["name"], r["service"], datetime.fromisoformat(r["start"]), datetime.fromisoformat(r["end"]),
                       r["status"])


class Calendar:
    def __init__(self, con: sqlite3.Connection, biz: Business) -> None:
        self.con, self.biz = con, biz
        # one connection is shared by the server's worker threads: changes take turns, so two callers booking at
        # once cannot interleave their transactions (and a rollback can never undo someone else's booking)
        self.lock = threading.RLock()

    # ---------------------------------------------------------------- rules
    def check(self, svc: Service, start: datetime, now: datetime, ignore_ref: str | None = None) -> None:
        """Raise BookingError when `start` (aware, business time zone) cannot be booked for `svc`."""
        start = start.astimezone(self.biz.tz)
        end = start + timedelta(minutes=svc.minutes)
        if start <= now:
            raise BookingError("That time has already passed.")
        if start.date() > (now.astimezone(self.biz.tz) + timedelta(days=self.biz.book_days_ahead)).date():
            raise BookingError(f"I can only book up to {self.biz.book_days_ahead} days ahead.")
        span = self.biz.hours[DAYS[start.weekday()]]
        if span is None:
            raise BookingError(f"We are closed on {start:%A}s.")
        opens = start.replace(hour=span[0].hour, minute=span[0].minute, second=0, microsecond=0)
        closes = start.replace(hour=span[1].hour, minute=span[1].minute, second=0, microsecond=0)
        if start < opens or end > closes:
            raise BookingError(f"On {start:%A}s we are open from {span[0]:%H:%M} to {span[1]:%H:%M}.")
        if (start.minute % self.biz.slot_minutes) or start.second or start.microsecond:
            raise BookingError(f"Appointments start every {self.biz.slot_minutes} minutes.")
        if self._overlaps(start, end, ignore_ref):
            raise BookingError("That time is already taken.")

    def _overlaps(self, start: datetime, end: datetime, ignore_ref: str | None) -> bool:
        # times are stored with their UTC offset, which changes on clock-change days: narrow down by text with a
        # day of margin, then compare real datetimes
        lo, hi = (start - timedelta(days=1)).isoformat(), (end + timedelta(days=1)).isoformat()
        rows = self.con.execute("SELECT * FROM appointments WHERE status='booked' AND start < ? AND end > ? AND ref IS NOT ?",
                                (hi, lo, ignore_ref)).fetchall()
        return any(a.start < end and a.end > start for a in map(_row, rows))

    def free_slots(self, svc: Service, day: date, now: datetime, limit: int = 3, after: datetime | None = None) -> list[datetime]:
        """The first `limit` bookable start times on `day` (optionally at or after `after`)."""
        span = self.biz.hours[DAYS[day.weekday()]]
        if span is None:
            return []
        t = datetime.combine(day, span[0], tzinfo=self.biz.tz)
        out: list[datetime] = []
        while len(out) < limit and t.time() < span[1]:
            if after is None or t >= after:
                try:
                    self.check(svc, t, now)
                    out.append(t)
                except BookingError:
                    pass
            t += timedelta(minutes=self.biz.slot_minutes)
        return out

    def next_free(self, svc: Service, start: datetime, now: datetime, limit: int = 3) -> list[datetime]:
        """Free start times nearest after `start`: the rest of that day, then the following days (up to a week)."""
        out: list[datetime] = []
        day = start.date()
        for i in range(8):
            out += self.free_slots(svc, day + timedelta(days=i), now, limit - len(out), after=start if i == 0 else None)
            if len(out) >= limit:
                break
        return out

    # ---------------------------------------------------------------- changes (each in one write transaction)
    def book(self, name: str, svc: Service, start: datetime, now: datetime, phone: str = "") -> Appointment:
        with self.lock:
            return self._book(name, svc, start, now, phone)

    def _book(self, name: str, svc: Service, start: datetime, now: datetime, phone: str) -> Appointment:
        name = " ".join(name.split())[:80]
        if not name:
            raise BookingError("I need a name for the booking.")
        start = start.astimezone(self.biz.tz)
        self.con.execute("BEGIN IMMEDIATE")
        try:
            self.check(svc, start, now)
            ref = new_ref()
            self.con.execute("INSERT INTO appointments (ref, name, phone, service, start, end, created_at) VALUES (?,?,?,?,?,?,?)",
                             (ref, name, phone[:32], svc.id, start.isoformat(), (start + timedelta(minutes=svc.minutes)).isoformat(),
                              now.isoformat()))
            self.con.execute("COMMIT")
        except BaseException:
            self.con.execute("ROLLBACK")
            raise
        appt = self.get(ref)
        assert appt is not None
        return appt

    def get(self, ref: str) -> Appointment | None:
        r = self.con.execute("SELECT * FROM appointments WHERE ref=?", (ref.strip().upper(),)).fetchone()
        return _row(r) if r else None

    def upcoming_for(self, name: str, now: datetime) -> list[Appointment]:
        rows = self.con.execute("SELECT * FROM appointments WHERE status='booked' AND lower(name)=?",
                                (" ".join(name.split()).lower(),)).fetchall()
        return sorted((a for a in map(_row, rows) if a.start > now), key=lambda a: a.start)  # compared as datetimes, not text

    def purge_created_before(self, cutoff: datetime) -> int:
        """Delete appointments made before `cutoff` (the public demo forgets its bookings after a day)."""
        with self.lock:
            rows = self.con.execute("SELECT ref, created_at FROM appointments").fetchall()
            old = [r["ref"] for r in rows if datetime.fromisoformat(r["created_at"]) < cutoff]
            for ref in old:
                self.con.execute("DELETE FROM appointments WHERE ref=?", (ref,))
            return len(old)

    def reschedule(self, ref: str, start: datetime, now: datetime) -> Appointment:
        with self.lock:
            return self._reschedule(ref, start, now)

    def _reschedule(self, ref: str, start: datetime, now: datetime) -> Appointment:
        self.con.execute("BEGIN IMMEDIATE")
        try:
            cur = self.get(ref)
            if cur is None or cur.status != "booked" or cur.start <= now:
                raise BookingError("I could not find an upcoming booking with that reference.")
            svc = self.biz.service(cur.service)
            assert svc is not None
            start = start.astimezone(self.biz.tz)
            self.check(svc, start, now, ignore_ref=cur.ref)
            self.con.execute("UPDATE appointments SET start=?, end=? WHERE ref=?",
                             (start.isoformat(), (start + timedelta(minutes=svc.minutes)).isoformat(), cur.ref))
            self.con.execute("COMMIT")
        except BaseException:
            self.con.execute("ROLLBACK")
            raise
        appt = self.get(ref)
        assert appt is not None
        return appt

    def cancel(self, ref: str, now: datetime) -> Appointment:
        with self.lock:
            cur = self.get(ref)
            if cur is None or cur.status != "booked" or cur.start <= now:
                raise BookingError("I could not find an upcoming booking with that reference.")
            self.con.execute("UPDATE appointments SET status='cancelled' WHERE ref=? AND status='booked'", (cur.ref,))
        appt = self.get(ref)
        assert appt is not None
        return appt
