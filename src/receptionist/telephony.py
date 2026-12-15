"""Phone adapter interface, with a Twilio implementation that is ready but not wired to an account.

A phone platform calls us on each turn; we answer with instructions. For Twilio that is TwiML:
  incoming call -> <Say> greeting inside <Gather input="speech" action="/twilio/gather">
  each utterance (POST SpeechResult) -> <Say> reply + the next <Gather>, or <Hangup/> / <Dial> (human handoff).
Requests are verified with Twilio's X-Twilio-Signature scheme: base64(HMAC-SHA1(auth token, full URL + every POST
parameter name and value, sorted by name)). Checked in tests against the official `twilio` package.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
from typing import Protocol
from xml.sax.saxutils import escape, quoteattr


class PhoneAdapter(Protocol):
    def greeting(self, text: str) -> str: ...
    def turn(self, text: str, ended: bool, handoff: bool) -> str: ...
    def verify(self, url: str, params: dict[str, str], signature: str | None) -> bool: ...


class TwilioAdapter:
    content_type = "application/xml"

    def __init__(self, auth_token: str, gather_url: str = "/twilio/gather", handoff_number: str = "",
                 voice: str = "Polly.Joanna", language: str = "en-IN") -> None:
        self.token, self.gather_url, self.handoff_number = auth_token, gather_url, handoff_number
        self.voice, self.language = voice, language

    def _say(self, text: str) -> str:
        return f"<Say voice={quoteattr(self.voice)} language={quoteattr(self.language)}>{escape(text)}</Say>"

    def _gather(self, text: str) -> str:
        return (f"<Gather input=\"speech\" action={quoteattr(self.gather_url)} method=\"POST\" speechTimeout=\"auto\" "
                f"language={quoteattr(self.language)}>{self._say(text)}</Gather>"
                + self._say("Sorry, I didn't hear anything. Goodbye.") + "<Hangup/>")

    def greeting(self, text: str) -> str:
        return f'<?xml version="1.0" encoding="UTF-8"?><Response>{self._gather(text)}</Response>'

    def turn(self, text: str, ended: bool, handoff: bool) -> str:
        if handoff and self.handoff_number:
            body = self._say(text) + f"<Dial>{escape(self.handoff_number)}</Dial>"
        elif ended or handoff:
            body = self._say(text) + "<Hangup/>"
        else:
            body = self._gather(text)
        return f'<?xml version="1.0" encoding="UTF-8"?><Response>{body}</Response>'

    def signature(self, url: str, params: dict[str, str]) -> str:
        s = url + "".join(k + params[k] for k in sorted(params))
        return base64.b64encode(hmac.new(self.token.encode(), s.encode(), hashlib.sha1).digest()).decode()

    def verify(self, url: str, params: dict[str, str], signature: str | None) -> bool:
        if not self.token or not signature:
            return False
        return hmac.compare_digest(self.signature(url, params), signature)
