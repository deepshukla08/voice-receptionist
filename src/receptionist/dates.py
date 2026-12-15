"""Spoken dates and times -> date / time objects (rule-based, used by the keyless parser and to check model output).
Relative words resolve against `today` in the business time zone."""
from __future__ import annotations

import re
from datetime import date, time, timedelta

WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
_MONTH = r"(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"


def _future(d: date, today: date) -> date:
    """A day/month without a year: this year, or next year if it already passed."""
    return d if d >= today else d.replace(year=d.year + 1)


def parse_date(text: str, today: date) -> date | None:
    t = text.lower()
    if re.search(r"\bday after tomorrow\b", t):
        return today + timedelta(days=2)
    if re.search(r"\btomorrow\b", t):
        return today + timedelta(days=1)
    if re.search(r"\btoday\b", t):
        return today
    m = re.search(r"\b(\d{4})-(\d{2})-(\d{2})\b", t)
    if m:
        try:
            return date(int(m[1]), int(m[2]), int(m[3]))
        except ValueError:
            return None
    m = re.search(rf"\b(\d{{1,2}})(?:st|nd|rd|th)?(?:\s+of)?\s+{_MONTH}\b", t) or None
    m2 = re.search(rf"\b{_MONTH}\s+(\d{{1,2}})(?:st|nd|rd|th)?\b", t)
    try:
        if m:
            return _future(date(today.year, MONTHS.index(m[2][:3]) + 1, int(m[1])), today)
        if m2:
            return _future(date(today.year, MONTHS.index(m2[1][:3]) + 1, int(m2[2])), today)
    except ValueError:
        return None
    m = re.search(r"\b(next\s+)?(" + "|".join(WEEKDAYS) + r")\b", t)
    if m:
        ahead = (WEEKDAYS.index(m[2]) - today.weekday()) % 7
        if ahead == 0 or m[1]:
            ahead = ahead or 7
        return today + timedelta(days=ahead)
    return None


def parse_time(text: str) -> time | None:
    t = text.lower().replace(".", "")
    if re.search(r"\bnoon\b|\bmidday\b", t):
        return time(12, 0)
    m = re.search(r"\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a m|p m)\b", t)
    if m:
        h, mi = int(m[1]), int(m[2] or 0)
        if not 1 <= h <= 12 or mi > 59:
            return None
        pm = m[3].replace(" ", "") == "pm"
        return time((h % 12) + (12 if pm else 0), mi)
    m = re.search(r"\b([01]?\d|2[0-3]):([0-5]\d)\b", t)
    if m:
        return time(int(m[1]), int(m[2]))
    # speech recognition writes "nine thirty" as "930" and "ten fifteen am" as "1015 am"
    m = re.search(r"\b(\d{1,2})([0-5]\d)\s*(am|pm|a m|p m)?\b(?!\s*(?:rupees|rs|dollars|pounds|euros|minutes|mins))", t)
    if m and 1 <= int(m[1]) <= 12:
        h, mi = int(m[1]), int(m[2])
        if m[3]:
            return time((h % 12) + (12 if m[3].replace(" ", "") == "pm" else 0), mi)
        return time(h + 12 if h < 8 else h, mi)
    spoken = _spoken_time(t)
    if spoken:
        return spoken
    m = re.search(r"\b(?:at|around|for)\s+(\d{1,2})(?:\s*o'?clock)?\b(?!\s*(?:st|nd|rd|th|minutes|mins|days|people))", t)
    if m:
        h = int(m[1])
        if 1 <= h <= 12:
            return time(h + 12 if h < 8 else h, 0)   # "at 3" on the phone means 3 pm; "at 9" means 9 am
        if 13 <= h <= 23:
            return time(h, 0)
    return None


_HOURS = {w: i for i, w in enumerate("one two three four five six seven eight nine ten eleven twelve".split(), 1)}
_MINS = {"o'clock": 0, "oclock": 0, "fifteen": 15, "thirty": 30, "forty five": 45, "forty-five": 45}


def _spoken_time(t: str) -> time | None:
    """'half past nine', 'quarter to ten', 'nine thirty', 'ten o'clock' (phone rule: 1-7 means afternoon)."""
    hours = "|".join(_HOURS)
    pm = re.search(r"\b(pm|p m|in the afternoon|in the evening)\b", t)
    am = re.search(r"\b(am|a m|in the morning)\b", t)

    def make(h: int, mi: int) -> time:
        if pm and h < 12:
            h += 12
        elif not am and h < 8:
            h += 12
        return time(h % 24, mi)

    m = re.search(rf"\b(half|quarter) (past|to) ({hours})\b", t)
    if m:
        h, mi = _HOURS[m[3]], 30 if m[1] == "half" else 15
        if m[2] == "to":
            h, mi = (h - 2) % 12 + 1, 45
        return make(h, mi)
    m = re.search(rf"\b({hours}) (o'?clock|fifteen|thirty|forty[ -]five)\b", t)
    if m:
        return make(_HOURS[m[1]], _MINS[m[2].replace("oclock", "o'clock")])
    return None
