"""The conversation engine: a small state machine per call. It decides what to ask next and says every sentence
itself (templates), so the receptionist never invents availability, prices or policies. The NLU only fills fields.

Flows: answer FAQs from config; book (service -> date -> time -> name -> confirm); reschedule (reference -> new date
and time -> confirm); cancel (reference -> confirm); "talk to a human" at any point ends with a handoff.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, datetime, time
from typing import Literal

from .booking import Appointment, BookingError, Calendar
from .business import Business
from .nlu import NLU, Context, Parsed

Stage = Literal["open", "collect", "confirm", "done", "handoff"]
MAX_TURNS = 40


@dataclass
class Call:
    id: str
    stage: Stage = "open"
    intent: str | None = None          # book | reschedule | cancel
    name: str | None = None
    service: str | None = None
    day: date | None = None
    at: time | None = None
    ref: str | None = None
    offered: list[str] = field(default_factory=list)   # ISO starts offered as alternatives
    expecting: str | None = None
    turns: int = 0
    transcript: list[tuple[str, str]] = field(default_factory=list)
    result: dict[str, str] = field(default_factory=dict)
    misses: int = 0                    # turns in a row we could not understand (varies the fallback)


def _when(dt: datetime) -> str:
    return f"{dt:%A} {dt.day} {dt:%B} at {dt:%I:%M %p}".replace(" 0", " ").replace(":00 ", " ")


_CHAT = {
    "hear": r"(can|could) you hear me|are you (still )?there|hello\?|you there",
    "how": r"how are (you|u)|how's it going|how are things|how do you do",
    "who": (r"who (is this|are you|am i (talking|speaking) to)|are you (a |an )?(robot|bot|ai|real|human|person)"
            r"|(are you|is this) (the |a )?(receptionist|reception|front desk|clinic)( (at|of|for|from))?"),
    "fine": (r"(i'?m|im|i am) (good|fine|great|well|ok(ay)?|alright|all right|doing (good|well|fine|great|ok(ay)?))"
             r"|(doing|all) (good|well|fine|great)|not bad|good thanks|fine thanks"),
    "thanks": r"thanks|thank you|cheers",
    "hi": r"hello|hi|hey|hiya|good (morning|afternoon|evening)|what'?s up|wassup|namaste",
}
_FILLER = (r"(?<![a-z'])(i'm|im|i am|not bad|thank you|there|so|um+|uh+|oh|ok(ay)?|yeah|yes|please|again|ma'?am|sir"
           r"|madam|and|just|i|said|wanted|to|say|a|lot|am|good|fine|great|well|doing|very|pretty|too|you)(?![a-z'])")
_NAME = "<name>"  # stands in for the business name, which callers say in small talk ("is this Lakeside Physio?")
SMALL_TALK = {
    "hi": "Hi there! How can I help you today?",
    "how": "I'm doing well, thanks for asking. How can I help you today?",
    "hear": "Yes, I can hear you fine. How can I help?",
    "who": ("I'm the AI receptionist for {name}. I can book, move or cancel appointments and answer questions about "
            "the clinic. What do you need?"),
    "thanks": "You're welcome. Is there anything I can help you with?",
    "fine": "Glad to hear it. How can I help you today?",
}
SMALL_TALK_MIDCALL = {"hi": "Hi, I'm here.", "how": "I'm well, thank you.", "hear": "Yes, I can hear you.",
                      "fine": "Glad to hear it.",
                      "who": "I'm the clinic's AI receptionist.", "thanks": "You're welcome."}


def small_talk(text: str, business_name: str = "", service_words: frozenset[str] = frozenset()) -> str | None:
    """The kind of small talk when the caller said only that ("hello, hey, what's up"), else None.

    Digits always mean a real request ("hello, at 3"). The business name is only recognised as a whole phrase or by
    its first word ("Lakeside"), and never by a word that is also a service ("Massage Studio": "massage")."""
    t = " " + re.sub(r"[^a-z0-9' ?]+", " ", text.lower()) + " "
    if re.search(r"[0-9]", t):
        return None
    words = business_name.lower().split()
    first = [w for w in words[:1] if w not in service_words]
    for phrase in ([" ".join(words)] if len(words) > 1 else []) + first:
        t = re.sub(r"(?<![a-z])(?:(?:at|of|for|from|the) )?" + re.escape(phrase) + r"(?![a-z])", f" {_NAME} ", t)
    named = _NAME in t
    t = t.replace(_NAME, " ")
    found = [k for k, pat in _CHAT.items() if re.search(r"(?<![a-z])(" + pat + r")(?![a-z])", t)]
    if not found and named and re.fullmatch(r"\s*((hi|hello|hey) )?\s*is this\s*\?*\s*", t):
        return "who"  # "is this Lakeside Physio?"
    if not found:
        return None
    rest = t
    for pat in _CHAT.values():
        rest = re.sub(r"(?<![a-z])(" + pat + r")(?![a-z])", " ", rest)
    rest = re.sub(_FILLER, " ", rest.replace("?", " "))
    if rest.split():
        return None  # there is a real request in it too: let the normal flow handle it
    return found[0]


REPHRASE = {
    "service": "Would you like a first assessment, a follow-up session or a sports massage?",
    "date": "Which day would you like to come in? For example, Monday, or tomorrow.",
    "time": "What time would you like? You can say something like nine thirty, or 3 pm.",
    "name": "Could you tell me your full name, please?",
    "ref": "What is your booking reference? It is six letters and numbers.",
    "confirm": "Shall I go ahead and book it? Please say yes or no.",
}


class Receptionist:
    def __init__(self, biz: Business, calendar: Calendar, nlu: NLU) -> None:
        self.biz, self.cal, self.nlu = biz, calendar, nlu
        self._service_words = frozenset(w for s in biz.services for a in [s.name, *s.aliases] for w in a.lower().split())

    def greet(self, call: Call) -> str:
        msg = f"Hi, thanks for calling {self.biz.name}. How can I help you today?"
        call.transcript.append(("receptionist", msg))
        return msg

    def reply(self, call: Call, text: str, now: datetime) -> str:
        call.turns += 1
        call.transcript.append(("caller", text))
        if call.stage in ("done", "handoff"):
            msg = "This call has ended. Please call again if you need anything else."
        elif call.turns > MAX_TURNS:
            msg = self._handoff(call, "I'm sorry this is taking so long.")
        else:
            p = self.nlu.parse(text, Context(today=now.astimezone(self.biz.tz).date(), expecting=call.expecting))
            msg = self._turn(call, p, text, now)
            last = next((m for who, m in reversed(call.transcript[:-1]) if who == "receptionist"), None)
            if msg == last and call.expecting in REPHRASE:
                # nothing new understood: say so and give an example, instead of the same words again
                msg = "Sorry, I didn't catch that. " + REPHRASE[call.expecting]
        call.transcript.append(("receptionist", msg))
        return msg

    # ---------------------------------------------------------------- one turn
    def _turn(self, call: Call, p: Parsed, text: str, now: datetime) -> str:
        chat = small_talk(text, self.biz.name, self._service_words)
        if chat and call.stage != "confirm":
            # "hello?", "how are you", "can you hear me": answer like a person, then carry on where we were
            if call.intent is None:
                return SMALL_TALK[chat].format(name=self.biz.name)
            return SMALL_TALK_MIDCALL[chat] + " " + self._ask(call, "", now)
        if p.intent == "human":
            return self._handoff(call)
        if call.stage == "confirm":
            if p.intent == "yes":
                return self._commit(call, now)
            if p.intent == "no":
                call.stage, call.at, call.offered = "collect", None, []
                return self._ask(call, "No problem. ", now)
        if p.intent in ("book", "reschedule", "cancel") and p.intent != call.intent:
            call.intent, call.stage, call.offered = p.intent, "collect", []
            if p.intent != "book":
                call.day = call.at = None
        self._merge(call, p, now)
        if call.intent is None and p.intent == "no" and call.turns > 1:
            call.stage, call.expecting = "done", None
            return "Thank you for calling. Goodbye."
        if call.intent is None:
            answer = self.biz.faq(text)
            if answer:
                call.misses = 0
                return answer + " Is there anything else I can help with?"
            if p.name:                      # "I am Deep": a person introducing themselves, not a confusing request
                call.misses = 0
                return f"Nice to meet you, {p.name.split()[0]}. How can I help you today?"
            call.misses += 1
            if call.misses == 1:
                return ("Sorry, I didn't quite get that. I can book, move or cancel an appointment, or answer questions "
                        "about prices, opening hours and how to find us. What would you like to do?")
            return ("Sorry, I'm still not sure what you need. You can say something like: book a massage on Friday, "
                    "or, what are your opening hours?")
        call.misses = 0
        prefix = ""
        if p.intent == "faq" or (call.expecting not in ("name", "ref") and self.biz.faq(text) and not self._progress(p)):
            answer = self.biz.faq(text)
            prefix = (answer + " ") if answer else ""
        return self._ask(call, prefix, now)

    @staticmethod
    def _progress(p: Parsed) -> bool:
        return any(v is not None for v in (p.name, p.service, p.date, p.time, p.ref, p.choice))

    def _merge(self, call: Call, p: Parsed, now: datetime) -> None:
        if p.choice and call.offered and p.time is None:
            iso = call.offered[min(p.choice, len(call.offered)) - 1]
            dt = datetime.fromisoformat(iso)
            call.day, call.at = dt.date(), dt.time()
        call.name = p.name or call.name
        call.service = p.service or call.service
        call.ref = p.ref or call.ref
        if p.date:
            call.day = p.date
        if p.time:
            call.at = p.time
            if call.day is None and call.offered:          # "the 10:30 one" after offering times on one day
                call.day = datetime.fromisoformat(call.offered[0]).date()

    # ---------------------------------------------------------------- what to ask next
    def _ask(self, call: Call, prefix: str, now: datetime) -> str:
        if call.intent == "book":
            return prefix + self._ask_book(call, now)
        if call.intent == "reschedule":
            return prefix + self._ask_reschedule(call, now)
        return prefix + self._ask_cancel(call, now)

    def _expect(self, call: Call, field_name: str, question: str) -> str:
        call.expecting = field_name
        return question

    def _start(self, call: Call) -> datetime | None:
        if call.day is None or call.at is None:
            return None
        return datetime.combine(call.day, call.at, tzinfo=self.biz.tz)

    def _check_time(self, call: Call, svc_id: str, now: datetime, ignore_ref: str | None = None) -> str | None:
        """None when the chosen time works; otherwise the reason plus the nearest free times (remembered as offers)."""
        svc = self.biz.service(svc_id)
        start = self._start(call)
        assert svc is not None and start is not None
        try:
            self.cal.check(svc, start, now, ignore_ref=ignore_ref)
            return None
        except BookingError as ex:
            alts = self.cal.next_free(svc, max(start, now), now)
            call.offered = [a.isoformat() for a in alts]
            call.day = call.at = None      # the caller now picks one of the offers (or names another day)
            if not alts:
                return self._expect(call, "date", f"{ex} I have nothing free in the next week from then. Which other day suits you?")
            opts = ", ".join(_when(a) for a in alts[:-1]) + (" or " if len(alts) > 1 else "") + _when(alts[-1])
            return self._expect(call, "time", f"{ex} The nearest free times are {opts}. Which would you like?")

    def _ask_book(self, call: Call, now: datetime) -> str:
        if call.service is None:
            names = ", ".join(s.name for s in self.biz.services[:-1]) + " or " + self.biz.services[-1].name
            return self._expect(call, "service", f"Which appointment would you like: {names}?")
        if call.day is None and call.offered:
            return self._expect(call, "time", "The free times I have are " + self._offers(call) + ". Which would you like?")
        if call.day is None:
            return self._expect(call, "date", "Which day would suit you?")
        if call.at is None:
            svc = self.biz.service(call.service)
            assert svc is not None
            free = self.cal.free_slots(svc, call.day, now)
            if not free:
                alts = self.cal.next_free(svc, datetime.combine(call.day, time(0), tzinfo=self.biz.tz), now)
                call.offered, call.day = [a.isoformat() for a in alts], None
                if not alts:
                    return self._expect(call, "date", "I have nothing free that day or the week after. Which other day suits you?")
                return self._expect(call, "time", "That day is full or we are closed. The nearest free times are "
                                    + ", ".join(_when(a) for a in alts) + ". Which would you like?")
            call.offered = [a.isoformat() for a in free]
            return self._expect(call, "time", f"What time on {call.day:%A}? The first free times are "
                                + ", ".join(f"{a:%I:%M %p}".lstrip("0") for a in free) + ".")
        problem = self._check_time(call, call.service, now)
        if problem:
            return problem
        if call.name is None:
            return self._expect(call, "name", "Can I have your name for the booking?")
        svc = self.biz.service(call.service)
        start = self._start(call)
        assert svc is not None and start is not None
        call.stage = "confirm"
        return self._expect(call, "confirm", f"So that's a {svc.name} on {_when(start)} for {call.name}. Shall I book it?")

    def _find(self, call: Call, now: datetime) -> Appointment | None:
        if call.ref:
            a = self.cal.get(call.ref)
            return a if a and a.status == "booked" and a.start > now else None
        if call.name:
            found = self.cal.upcoming_for(call.name, now)
            if len(found) == 1:
                call.ref = found[0].ref
                return found[0]
        return None

    def _ask_reschedule(self, call: Call, now: datetime) -> str:
        appt = self._find(call, now)
        if appt is None:
            return self._missing_booking(call)
        if call.day is None and call.offered:
            return self._expect(call, "time", "The free times I have are " + self._offers(call) + ". Which would you like?")
        if call.day is None:
            return self._expect(call, "date", f"I have your {self._svc_name(appt)} on {_when(appt.start)}. Which day would you like instead?")
        if call.at is None:
            return self._expect(call, "time", f"What time on {call.day:%A}?")
        problem = self._check_time(call, appt.service, now, ignore_ref=appt.ref)
        if problem:
            return problem
        start = self._start(call)
        assert start is not None
        call.stage = "confirm"
        return self._expect(call, "confirm", f"I'll move your {self._svc_name(appt)} from {_when(appt.start)} to {_when(start)}. Is that right?")

    def _ask_cancel(self, call: Call, now: datetime) -> str:
        appt = self._find(call, now)
        if appt is None:
            return self._missing_booking(call)
        call.stage = "confirm"
        return self._expect(call, "confirm", f"I have your {self._svc_name(appt)} on {_when(appt.start)}. Shall I cancel it?")

    def _missing_booking(self, call: Call) -> str:
        if call.ref:
            call.ref = None
            return self._expect(call, "ref", "I couldn't find an upcoming booking with that reference. Could you read it to me again? "
                                "It is the six-character code from your confirmation.")
        if call.name and call.expecting == "ref":
            call.name = None
            return self._expect(call, "ref", "I couldn't find one upcoming booking under that name. What is the six-character "
                                "reference? If you don't have it, say 'talk to someone' and I'll pass you to the team.")
        return self._expect(call, "ref", "What is your booking reference, or the name the booking is under?")

    @staticmethod
    def _offers(call: Call) -> str:
        alts = [datetime.fromisoformat(a) for a in call.offered]
        return ", ".join(_when(a) for a in alts[:-1]) + (" or " if len(alts) > 1 else "") + _when(alts[-1])

    def _svc_name(self, appt: Appointment) -> str:
        svc = self.biz.service(appt.service)
        return svc.name if svc else "appointment"

    # ---------------------------------------------------------------- do it
    def _commit(self, call: Call, now: datetime) -> str:
        try:
            if call.intent == "book":
                svc = self.biz.service(call.service)
                start = self._start(call)
                assert svc is not None and start is not None and call.name
                appt = self.cal.book(call.name, svc, start, now)
                msg = f"You're booked for a {svc.name} on {_when(appt.start)}. Your reference is {' '.join(appt.ref)}."
            elif call.intent == "reschedule":
                start = self._start(call)
                assert call.ref and start is not None
                appt = self.cal.reschedule(call.ref, start, now)
                msg = f"Done. Your appointment is now on {_when(appt.start)}. Your reference stays {' '.join(appt.ref)}."
            else:
                assert call.ref
                appt = self.cal.cancel(call.ref, now)
                msg = f"Your {self._svc_name(appt)} on {_when(appt.start)} is cancelled."
        except BookingError as ex:            # someone took the slot between the question and the yes
            call.stage, call.at = "collect", None
            return f"{ex} " + self._ask(call, "", now)
        call.stage, call.expecting = "done", None
        call.result = {"action": call.intent or "", "ref": appt.ref, "start": appt.start.isoformat()}
        return msg + " Thank you for calling, goodbye."

    def _handoff(self, call: Call, prefix: str = "") -> str:
        call.stage, call.expecting = "handoff", None
        call.result = {"action": "handoff"}
        return (prefix + " " if prefix else "") + "Of course. I'm passing you to a member of the team now. Please hold."
