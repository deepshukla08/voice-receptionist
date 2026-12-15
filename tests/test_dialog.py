"""Whole conversations through the engine with the rule parser and a fixed clock."""
from datetime import datetime

import pytest

from receptionist.app import DEMO_CALLS
from receptionist.dialog import MAX_TURNS, Call

from .conftest import NOW, TZ


def talk(rec, lines, now=NOW):
    c = Call("t")
    rec.greet(c)
    replies = [rec.reply(c, line, now) for line in lines]
    return c, replies


def test_book_happy_path(rec, cal):
    c, r = talk(rec, ["I'd like to book a sports massage", "next monday", "at 10", "My name is Ana Lima", "yes please"])
    assert r[0] == "Which day would suit you?"
    assert r[1].startswith("What time on Monday? The first free times are 9:00 AM")
    assert r[3] == "So that's a sports massage on Monday 14 December at 10 AM for Ana Lima. Shall I book it?"
    assert r[4].startswith("You're booked for a sports massage on Monday 14 December at 10 AM. Your reference is ")
    assert c.stage == "done" and c.result["action"] == "book"
    appt = cal.get(c.result["ref"])
    assert appt.name == "Ana Lima" and appt.start == datetime(2026, 12, 14, 10, tzinfo=TZ)
    assert " ".join(appt.ref) in r[4]                                  # the reference is read out letter by letter


def test_everything_in_one_sentence(rec):
    c, r = talk(rec, ["Book a follow up next Tuesday at 4pm, my name is Ravi Kumar", "yes"])
    assert r[0].startswith("So that's a follow-up session on Tuesday 15 December at 4 PM for Ravi Kumar")
    assert c.stage == "done"


def test_unavailable_time_offers_alternatives_and_picks_by_ordinal(rec, cal):
    c, r = talk(rec, ["book a first assessment tomorrow at 3pm"])
    assert r[0].startswith("On Saturdays we see patients from 10:00 to 14:00. The nearest free times are Monday 14 December at 9 AM")
    r2 = rec.reply(c, "this is Ravi Kumar", NOW)                     # answers something else: offers repeated
    assert r2.startswith("The free times I have are Monday 14 December at 9 AM")
    r3 = rec.reply(c, "the second one", NOW)
    assert r3 == "So that's a first assessment on Monday 14 December at 9:15 AM for Ravi Kumar. Shall I book it?"
    rec.reply(c, "yes", NOW)
    assert cal.get(c.result["ref"]).start == datetime(2026, 12, 14, 9, 15, tzinfo=TZ)


def test_slot_taken_between_question_and_yes(rec, cal, biz):
    c, _ = talk(rec, ["book a massage next monday at 10, I'm Ana Lima"])
    assert c.stage == "confirm"
    cal.book("Someone Else", biz.service("massage"), datetime(2026, 12, 14, 10, tzinfo=TZ), NOW)
    r = rec.reply(c, "yes", NOW)
    assert r.startswith("That time is already taken. That time is already taken.") or "already taken" in r
    assert c.stage == "collect" and c.offered


def test_saying_no_at_confirm_asks_again(rec):
    c, r = talk(rec, ["book a massage next monday at 10, I'm Ana Lima", "no"])
    assert r[1].startswith("No problem. What time on Monday?") and c.stage == "collect"


def test_reschedule_by_reference_spoken_letter_by_letter(rec, cal, biz):
    a = cal.book("Ana Lima", biz.service("massage"), datetime(2026, 12, 14, 10, tzinfo=TZ), NOW)
    c, r = talk(rec, ["I need to move my appointment", " ".join(a.ref), "Tuesday at 11am", "yes"])
    assert r[1] == "I have your sports massage on Monday 14 December at 10 AM. Which day would you like instead?"
    assert r[2] == "I'll move your sports massage from Monday 14 December at 10 AM to Tuesday 15 December at 11 AM. Is that right?"
    assert cal.get(a.ref).start == datetime(2026, 12, 15, 11, tzinfo=TZ) and c.result["action"] == "reschedule"


def test_cancel_by_name(rec, cal, biz):
    a = cal.book("Ravi Kumar", biz.service("assessment"), datetime(2026, 12, 14, 9, tzinfo=TZ), NOW)
    c, r = talk(rec, ["cancel please", "my name is Nobody Here", "Ravi Kumar", "yes"])
    assert "couldn't find one upcoming booking under that name" in r[1] and "talk to someone" in r[1]
    assert r[2] == "I have your first assessment on Monday 14 December at 9 AM. Shall I cancel it?"
    assert cal.get(a.ref).status == "cancelled" and c.stage == "done"


def test_faq_answers_come_from_config(rec, biz):
    c, r = talk(rec, ["How much does it cost?", "where do I park", "no, that's all"])
    assert r[0].startswith(biz.faqs[0].answer) and r[1].startswith(biz.faqs[1].answer)
    assert r[2] == "Thank you for calling. Goodbye." and c.stage == "done"


def test_faq_in_the_middle_of_a_booking_keeps_the_question(rec):
    _, r = talk(rec, ["book a massage", "how much is it?"])
    assert r[1].startswith("A first assessment is 1,500 rupees") and r[1].endswith("Which day would suit you?")


def test_unknown_request(rec):
    _, r = talk(rec, ["do you sell gift vouchers"])
    assert r[0].startswith("Sorry, I didn't quite get that. I can book, move or cancel an appointment")
    _, r = talk(rec, ["do you sell gift vouchers", "gift vouchers"])
    assert r[1].startswith("Sorry, I'm still not sure what you need")


@pytest.mark.parametrize("said,starts", [
    ("hello", "Hi there!"), ("Hello, hey, what's up?", "Hi there!"), ("hi there", "Hi there!"),
    ("good morning", "Hi there!"), ("hi, how are you?", "I'm doing well"), ("can you hear me?", "Yes, I can hear you"),
    ("hello? are you there?", "Yes, I can hear you"), ("hello I'm good how are you", "I'm doing well"),
    ("are you a robot", "I'm the AI receptionist for Lakeside Physio"),
    ("thank you", "You're welcome"), ("hey, are you receptionist at Lakeside?", "I'm the AI receptionist"),
    ("is this Lakeside Physio?", "I'm the AI receptionist"), ("are you the receptionist", "I'm the AI receptionist"),
])
def test_small_talk_gets_a_human_answer(rec, said, starts):
    c, r = talk(rec, [said])
    assert r[0].startswith(starts), r[0]
    assert c.intent is None and c.stage == "open"


def test_small_talk_with_a_request_is_a_request(rec):
    _, r = talk(rec, ["hi, I'd like to book a sports massage"])
    assert r[0] == "Which day would suit you?"
    _, r = talk(rec, ["hello, how much is a session?"])
    assert r[0].startswith("A first assessment is 1,500 rupees")


def test_small_talk_mid_booking_keeps_the_question_and_is_not_a_name(rec):
    c, r = talk(rec, ["book a massage", "next monday", "at 10", "hello?"])
    assert r[3] == "Yes, I can hear you. Can I have your name for the booking?", r[3]
    assert c.name is None


def test_handoff_any_time_and_call_end(rec):
    c, r = talk(rec, ["book a massage", "actually can I talk to a real person"])
    assert r[1].startswith("Of course. I'm passing you to a member of the team") and c.stage == "handoff"
    assert rec.reply(c, "hello?", NOW).startswith("This call has ended")


def test_runaway_call_is_handed_off(rec):
    c = Call("t")
    for _ in range(MAX_TURNS + 1):
        rec.reply(c, "blah", NOW)
    assert c.stage == "handoff"


def test_transcript_is_kept(rec):
    c, _ = talk(rec, ["hello"])
    assert [w for w, _ in c.transcript] == ["receptionist", "caller", "receptionist"]


@pytest.mark.parametrize("script", DEMO_CALLS, ids=[s["title"] for s in DEMO_CALLS])
def test_demo_scripts_finish(rec, script):
    c, _ = talk(rec, script["lines"])
    assert c.stage in ("done", "handoff"), c.transcript


def test_is_this_with_a_question_is_not_small_talk(rec):
    _, r = talk(rec, ["is this open on Sunday?"])
    assert not r[0].startswith("I'm the AI receptionist"), r[0]


@pytest.mark.parametrize("said", ["hello, at 3", "thanks, for 2", "is this the 3:30?", "hi, at half past four",
                                  "is this open on Sunday?", "hi is this the massage"])
def test_small_talk_never_swallows_a_request(said):
    from receptionist.dialog import small_talk
    assert small_talk(said, "Lakeside Physio") is None, said


def test_service_words_in_the_business_name_are_not_ignored():
    from receptionist.dialog import small_talk
    assert small_talk("hi, massage please", "Massage Studio", frozenset({"massage"})) is None
    assert small_talk("is this Massage Studio?", "Massage Studio", frozenset({"massage"})) == "who"


def test_real_call_from_the_owner(rec):
    """The transcript of a real test call (speech recognition output as it came)."""
    c, r = talk(rec, ["hello I'm good how are you", "I would like to book an appointment", "my first assessment",
                      "my friend", "Monday next weekend next week I mean", "930 box"])
    assert r[0].startswith("I'm doing well")
    assert r[3].startswith("Sorry, I didn't catch that. Which day would you like")
    assert r[4].startswith("What time on Monday?")
    assert r[5].startswith("Can I have your name"), r[5]
    assert c.at is not None and (c.at.hour, c.at.minute) == (9, 30)


def test_second_real_call_from_the_owner(rec):
    """Second real call: a bare introduction, Hindi-English mix, and speech-to-text hearing "sports match"."""
    c, r = talk(rec, ["hello", "I am Deep", "ab main would like to book an appointment please",
                      "I would like to book a sports match please"])
    assert r[0].startswith("Hi there")
    assert r[1] == "Nice to meet you, Deep. How can I help you today?"
    assert r[2].startswith("Which appointment would you like")
    assert c.service == "massage" and r[3].startswith("Which day"), r[3]
    assert c.name == "Deep"


@pytest.mark.parametrize("said,service", [
    ("sports match", "massage"), ("a massag please", "massage"), ("the assesment", "assessment"),
    ("follow up please", "followup"), ("consultation", "assessment"), ("sports", "massage"),
])
def test_garbled_service_names_are_understood_when_asked(rec, said, service):
    c, r = talk(rec, ["I'd like to book an appointment", said])
    assert c.service == service, r


@pytest.mark.parametrize("said", ["first thing Monday please", "I want an appointment", "sometime later"])
def test_common_words_do_not_pick_a_service(rec, said):
    c, _ = talk(rec, ["I'd like to book an appointment", said])
    assert c.service is None


@pytest.mark.parametrize("said,name", [
    ("I am Deep", "Deep"), ("this is Deep from Pune", "Deep"), ("hi, my name is Deep Shukla", "Deep Shukla"),
    ("I'm Deep and I want to book", "Deep"),
])
def test_introductions(rec, said, name):
    c, _ = talk(rec, [said])
    assert c.name == name


@pytest.mark.parametrize("said", ["I'm good", "I'm fine thanks", "not bad", "I am okay", "I'm doing well"])
def test_how_are_you_answers_are_not_names(rec, said):
    c, r = talk(rec, [said])
    assert c.name is None and r[0].startswith("Glad to hear it"), r
