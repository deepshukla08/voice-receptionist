"""Booking rules: hours, slot grid, overlaps, past, horizon, reschedule, cancel, references."""
from datetime import datetime, timedelta

import pytest

from receptionist import booking
from receptionist.booking import BookingError

from .conftest import NOW, TZ


def at(y, mo, d, h, mi=0):
    return datetime(y, mo, d, h, mi, tzinfo=TZ)


def test_book_and_get(cal, biz):
    a = cal.book("  ana   lima ", biz.service("followup"), at(2026, 12, 14, 10), NOW)
    assert a.name == "ana lima" and a.end - a.start == timedelta(minutes=30) and a.status == "booked"
    assert cal.get(a.ref.lower()) == a


@pytest.mark.parametrize("start, reason", [
    (at(2026, 12, 11, 9), "already passed"),
    (at(2026, 12, 13, 10), "closed on Sundays"),
    (at(2026, 12, 14, 8, 45), "from 09:00 to 18:00"),
    (at(2026, 12, 14, 17, 45), "from 09:00 to 18:00"),       # 30 min would end after closing
    (at(2026, 12, 12, 13, 30), "from 10:00 to 14:00"),       # Saturday, 60 min assessment ends 14:30
    (at(2026, 12, 14, 10, 10), "every 15 minutes"),
    (at(2027, 3, 1, 10), "60 days ahead"),
])
def test_rules(cal, biz, start, reason):
    svc = biz.service("assessment") if start.weekday() == 5 else biz.service("followup")
    with pytest.raises(BookingError, match=reason):
        cal.book("X", svc, start, NOW)


def test_no_overlaps_but_back_to_back_is_fine(cal, biz):
    cal.book("A", biz.service("assessment"), at(2026, 12, 14, 10), NOW)          # 10:00-11:00
    with pytest.raises(BookingError, match="taken"):
        cal.book("B", biz.service("followup"), at(2026, 12, 14, 10, 30), NOW)
    with pytest.raises(BookingError, match="taken"):
        cal.book("B", biz.service("assessment"), at(2026, 12, 14, 9, 15), NOW)    # 9:15-10:15 overlaps
    cal.book("C", biz.service("followup"), at(2026, 12, 14, 11), NOW)            # starts as A ends
    cal.book("D", biz.service("followup"), at(2026, 12, 14, 9, 30), NOW)         # ends as A starts


def test_free_slots_and_next_free(cal, biz):
    svc = biz.service("assessment")
    cal.book("A", svc, at(2026, 12, 14, 9), NOW)
    assert [s.strftime("%H:%M") for s in cal.free_slots(svc, at(2026, 12, 14, 0).date(), NOW)] == ["10:00", "10:15", "10:30"]
    assert cal.free_slots(svc, at(2026, 12, 13, 0).date(), NOW) == []                  # Sunday
    nxt = cal.next_free(svc, at(2026, 12, 12, 13, 30), NOW)                         # Saturday too late -> Monday
    assert [s.isoformat() for s in nxt] == [at(2026, 12, 14, 10).isoformat(), at(2026, 12, 14, 10, 15).isoformat(),
                                            at(2026, 12, 14, 10, 30).isoformat()]


def test_reschedule_and_cancel(cal, biz):
    a = cal.book("A", biz.service("followup"), at(2026, 12, 14, 10), NOW)
    b = cal.reschedule(a.ref, at(2026, 12, 14, 10, 15), NOW)                       # may overlap its own old time
    assert b.start == at(2026, 12, 14, 10, 15) and b.ref == a.ref
    other = cal.book("B", biz.service("followup"), at(2026, 12, 15, 10), NOW)
    with pytest.raises(BookingError, match="taken"):
        cal.reschedule(a.ref, at(2026, 12, 15, 10), NOW)
    assert cal.cancel(other.ref, NOW).status == "cancelled"
    cal.book("C", biz.service("followup"), at(2026, 12, 15, 10), NOW)              # a cancelled slot is free again
    with pytest.raises(BookingError, match="could not find"):
        cal.cancel(other.ref, NOW)
    with pytest.raises(BookingError, match="could not find"):
        cal.reschedule("ZZZZZZ", at(2026, 12, 16, 10), NOW)


def test_past_booking_cannot_be_changed(cal, biz):
    a = cal.book("A", biz.service("followup"), at(2026, 12, 14, 10), NOW)
    later = at(2026, 12, 14, 12)
    with pytest.raises(BookingError):
        cal.cancel(a.ref, later)


def test_refs_are_readable_and_mixed():
    for _ in range(300):
        r = booking.new_ref()
        assert len(r) == 6 and set(r) <= set(booking.REF_ALPHABET)
        assert any(c.isdigit() for c in r) and any(c.isalpha() for c in r)


def test_name_required(cal, biz):
    with pytest.raises(BookingError, match="name"):
        cal.book("   ", biz.service("followup"), at(2026, 12, 14, 10), NOW)
