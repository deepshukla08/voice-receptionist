"""HTTP API and the Twilio adapter (TwiML shape and signatures checked with the official twilio package)."""
import xml.etree.ElementTree as ET

import pytest
from fastapi.testclient import TestClient
from twilio.request_validator import RequestValidator

from receptionist.app import Calls, create_app
from receptionist.dialog import Call
from receptionist.nlu import RuleNLU
from receptionist.telephony import TwilioAdapter

from .conftest import NOW

TOKEN = "twilio-test-token-1234567890"
BASE = "https://receptionist.example.com"


@pytest.fixture
def client(biz, tmp_path):
    app = create_app(biz, str(tmp_path / "b.db"), RuleNLU(biz), now=lambda: NOW, twilio_token=TOKEN, public_base_url=BASE,
                     gemini_key="", agents_dir=tmp_path / "agents")
    return TestClient(app)


def test_health_and_pages(client):
    assert client.get("/health").json() == {"status": "ok", "business": "Lakeside Physio", "voice_ai": False, "model": None}
    for path, marker in (("/", "Call the demo clinic"), ("/setup", "Create and call her"), ("/call", "/static/call.js")):
        page = client.get(path)
        assert page.status_code == 200 and marker in page.text, path
    for f in ("app.css", "common.js", "home.js", "setup.js", "call.js", "live.js", "mic-worklet.js"):
        assert client.get("/static/" + f).status_code == 200, f
    assert client.get("/static/voice.js").status_code == 404   # the old browser speech pipeline is gone
    assert client.get("/static/app.css").headers["cache-control"] == "no-cache"   # never an old stylesheet with a new page
    assert client.get("/").headers["cache-control"] == "no-cache"


def test_page_is_not_cross_origin_isolated(client):
    # removed while the speech recogniser heard nothing in real use: the page stays like the version that worked
    assert "cross-origin-embedder-policy" not in client.get("/").headers


def test_call_over_http(client):
    start = client.post("/api/calls").json()
    assert start["reply"].startswith("Hi, thanks for calling Lakeside Physio")
    cid = start["id"]
    for line in ["book a follow up next monday at 10", "My name is Ana Lima"]:
        client.post(f"/api/calls/{cid}/say", json={"text": line})
    d = client.post(f"/api/calls/{cid}/say", json={"text": "yes"}).json()
    assert d["stage"] == "done" and d["result"]["action"] == "book" and len(d["result"]["ref"]) == 6
    assert client.post("/api/calls/nope/say", json={"text": "hi"}).status_code == 404
    assert client.post(f"/api/calls/{cid}/say", json={"text": ""}).status_code == 422


def test_sessions_expire_and_are_bounded():
    t = [0.0]
    calls = Calls(clock=lambda: t[0])
    calls.add(Call("a"))
    t[0] = 29 * 60
    assert calls.get("a") is not None                                 # touching it keeps it alive
    t[0] += 31 * 60
    assert calls.get("a") is None


# ---------------------------------------------------------------- phone adapter

def signed(url, params):
    return RequestValidator(TOKEN).compute_signature(url, params)


def test_signature_matches_twilio_library():
    params = {"CallSid": "CA123", "From": "+15550100", "SpeechResult": "book a massage & more"}
    ours = TwilioAdapter(TOKEN).signature(BASE + "/twilio/gather", params)
    assert ours == signed(BASE + "/twilio/gather", params)
    assert RequestValidator(TOKEN).validate(BASE + "/twilio/gather", params, ours)
    assert not TwilioAdapter(TOKEN).verify(BASE + "/twilio/gather", params, "bogus")
    assert not TwilioAdapter("").verify(BASE + "/twilio/gather", params, ours)


def test_twiml_is_valid_and_escaped():
    a = TwilioAdapter(TOKEN, handoff_number="+15550199")
    root = ET.fromstring(a.greeting("Hi <there> & welcome"))
    g = root.find("Gather")
    assert g is not None and g.get("input") == "speech" and g.get("action") == "/twilio/gather" and g.get("speechTimeout") == "auto"
    assert g.find("Say").text == "Hi <there> & welcome"
    assert ET.fromstring(a.turn("Bye", ended=True, handoff=False)).find("Hangup") is not None
    assert ET.fromstring(a.turn("Hold on", ended=False, handoff=True)).find("Dial").text == "+15550199"
    assert ET.fromstring(TwilioAdapter(TOKEN).turn("Hold on", ended=False, handoff=True)).find("Hangup") is not None


def test_twilio_call_flow(client):
    p1 = {"CallSid": "CA1", "From": "+15550100"}
    r = client.post("/twilio/voice", data=p1, headers={"X-Twilio-Signature": signed(BASE + "/twilio/voice", p1)})
    assert r.status_code == 200 and r.headers["content-type"].startswith("application/xml")
    assert "Hi, thanks for calling Lakeside Physio" in ET.fromstring(r.text).find("Gather/Say").text
    p2 = {"CallSid": "CA1", "SpeechResult": "can I talk to a real person"}
    r = client.post("/twilio/gather", data=p2, headers={"X-Twilio-Signature": signed(BASE + "/twilio/gather", p2)})
    root = ET.fromstring(r.text)
    assert "passing you to a member of the team" in root.find("Say").text and root.find("Hangup") is not None


def test_twilio_rejects_unsigned_and_fails_closed(client, biz, tmp_path):
    p = {"CallSid": "CA1"}
    assert client.post("/twilio/voice", data=p).status_code == 403
    assert client.post("/twilio/voice", data=p, headers={"X-Twilio-Signature": signed(BASE + "/twilio/other", p)}).status_code == 403
    off = TestClient(create_app(biz, str(tmp_path / "c.db"), RuleNLU(biz), now=lambda: NOW, twilio_token="", public_base_url=BASE,
                                gemini_key="", agents_dir=tmp_path / "agents2"))
    assert off.post("/twilio/voice", data=p).status_code == 503


def test_unknown_twilio_call_ends_politely(client):
    p = {"CallSid": "CA-unknown", "SpeechResult": "hello"}
    r = client.post("/twilio/gather", data=p, headers={"X-Twilio-Signature": signed(BASE + "/twilio/gather", p)})
    assert "lost track" in r.text and "<Hangup/>" in r.text

