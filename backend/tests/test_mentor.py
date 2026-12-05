"""AI mentor tests with a fake Gemini Live session (no network, no key)."""
from __future__ import annotations

import asyncio
import json
import os

os.environ.setdefault("ALLOWED_ORIGINS", "https://tester.github.io")
os.environ.setdefault("GEMINI_API_KEY", "test-not-a-real-key")
os.environ.setdefault("RATE_LIMIT_PER_MIN", "1000")
os.environ["MENTOR_ACCESS_CODE"] = "secret-42"

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from google.genai import types  # noqa: E402

from app import deps  # noqa: E402
from app.config import get_settings  # noqa: E402
from app.main import app  # noqa: E402
from app.services.mentor_service import MentorAccess, UsageLedger, map_live_error, system_instruction  # noqa: E402

ORIGIN = {"origin": "https://tester.github.io"}


def msg(**sc):
    return types.LiveServerMessage(server_content=types.LiveServerContent(**sc))


class FakeSession:
    def __init__(self, script):
        self.sent = []
        self.queue: asyncio.Queue = asyncio.Queue()
        self.script = script

    async def send_realtime_input(self, **kw):
        self.sent.append(kw)
        for m in self.script(kw):
            await self.queue.put(m)

    async def receive(self):
        while True:
            m = await self.queue.get()
            if m is None:
                return
            yield m
            if m.server_content and m.server_content.turn_complete:
                return


def default_script(kw):
    if "text" in kw and "Greet" in (kw["text"] or ""):
        return [msg(model_turn=types.Content(parts=[types.Part(inline_data=types.Blob(data=b"\x01\x00" * 240, mime_type="audio/pcm;rate=24000"))])),
                msg(output_transcription=types.Transcription(text="Hello! How are you?")),
                msg(turn_complete=True)]
    if kw.get("audio"):
        return [msg(input_transcription=types.Transcription(text="I am fine"))]
    if kw.get("text"):
        return [msg(interrupted=True), msg(output_transcription=types.Transcription(text="Great.")), msg(turn_complete=True)]
    return []


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    get_settings.cache_clear()
    for f in (deps.get_mentor_access, deps.get_mentor_ledger, deps.get_unlock_limiter):
        f.cache_clear()
    yield
    get_settings.cache_clear()


def use_fake(monkeypatch, script=default_script, fail=None):
    box = {}

    class CM:
        async def __aenter__(self):
            if fail:
                raise fail
            box["s"] = FakeSession(script)
            box["config"] = self.config
            return box["s"]

        async def __aexit__(self, *a):
            box["closed"] = True

    def connect(model, config):
        cm = CM(); cm.config = config; box["model"] = model
        return cm
    monkeypatch.setattr(deps, "get_live_connect", lambda: connect)
    return box


def token(c):
    r = c.post("/api/mentor/unlock", json={"code": "secret-42"}, headers=ORIGIN)
    assert r.status_code == 200
    return r.json()["token"]


START = {"type": "start", "learn": "en", "know": "kk", "level": "easy", "mode": "correct", "voice": "Puck"}


def test_status_and_unlock():
    c = TestClient(app)
    st = c.get("/api/mentor/status").json()
    assert st["enabled"] and not st["needs_code"] and st["left_today_s"] == 15 * 60
    assert st["paid"] == {"available": True, "daily_s": 900, "session_max_s": 900, "left_today_s": 900}
    assert st["free"] == {"available": True, "daily_s": 60, "left_today_s": 60}
    assert c.post("/api/mentor/unlock", json={"code": "nope"}).status_code == 403
    assert "token" in c.post("/api/mentor/unlock", json={"code": " secret-42 "}).json()
    assert c.get("/api/health").json()["mentor"]["enabled"] is True


def test_unlock_brute_force_limited():
    c = TestClient(app)
    codes = [c.post("/api/mentor/unlock", json={"code": f"x{i}"}).status_code for i in range(7)]
    assert codes[:5] == [403] * 5 and codes[5:] == [429, 429]


def test_access_pass_signature():
    a = MentorAccess(get_settings())
    t, _ = a.issue()
    assert a.valid(t)
    assert not a.valid(t[:-2] + "AA") and not a.valid("123.abc") and not a.valid("")
    os.environ["MENTOR_ACCESS_CODE"] = "changed"
    get_settings.cache_clear()
    assert not MentorAccess(get_settings()).valid(t)  # changing the code revokes old passes
    os.environ["MENTOR_ACCESS_CODE"] = "secret-42"


def test_live_session_round_trip(monkeypatch):
    box = use_fake(monkeypatch)
    c = TestClient(app)
    tok = token(c)
    with c.websocket_connect("/ws/mentor", headers=ORIGIN) as ws:
        ws.send_text(json.dumps({**START, "token": tok}))
        ready = ws.receive_json()
        assert ready["type"] == "ready" and ready["max_s"] == 15 * 60 and ready["voice"] == "Puck" and ready["tier"] == "paid"
        assert ws.receive_bytes() == b"\x01\x00" * 240          # the mentor's voice
        assert ws.receive_json() == {"type": "ai", "text": "Hello! How are you?"}
        assert ws.receive_json() == {"type": "turn_complete"}
        ws.send_bytes(b"\x00\x00" * 1600)                       # 100 ms of microphone
        assert ws.receive_json() == {"type": "user", "text": "I am fine"}
        ws.send_bytes(b"\x00" * 3)                              # odd length: ignored, not forwarded
        ws.send_text(json.dumps({"type": "text", "text": "  How   do I say thanks?  "}))
        assert ws.receive_json() == {"type": "interrupted"}
        assert ws.receive_json()["type"] == "ai"
        assert ws.receive_json()["type"] == "turn_complete"
        ws.send_text(json.dumps({"type": "stop"}))
        end = ws.receive_json()
        assert end["type"] == "ended" and end["reason"] == "stopped"
    s = box["s"]
    audio = [k for k in s.sent if k.get("audio")]
    assert len(audio) == 1 and audio[0]["audio"].mime_type == "audio/pcm;rate=16000"
    assert {"text": "How do I say thanks?"} in s.sent
    assert box["closed"] and box["model"] == "gemini-3.8-live"
    cfg = box["config"]
    assert cfg.response_modalities == [types.Modality.AUDIO]
    assert cfg.speech_config.voice_config.prebuilt_voice_config.voice_name == "Puck"
    assert cfg.input_audio_transcription is not None and cfg.output_audio_transcription is not None
    assert "Kazakh" in cfg.system_instruction and "English" in cfg.system_instruction
    assert deps.get_mentor_ledger().active == 0


def test_requires_pass_and_origin(monkeypatch):
    use_fake(monkeypatch)
    c = TestClient(app)
    with c.websocket_connect("/ws/mentor", headers=ORIGIN) as ws:
        ws.send_text(json.dumps({**START, "token": "1.bad"}))
        assert ws.receive_json()["code"] == "bad_code"
        assert ws.receive_json()["type"] == "ended"
    with pytest.raises(Exception):
        with c.websocket_connect("/ws/mentor", headers={"origin": "https://evil.example"}) as ws:
            ws.receive_text()


def test_bad_options_and_connect_errors(monkeypatch):
    c = TestClient(app)
    tok = token(c)
    use_fake(monkeypatch)
    with c.websocket_connect("/ws/mentor", headers=ORIGIN) as ws:
        ws.send_text(json.dumps({**START, "token": tok, "learn": "kk"}))
        assert ws.receive_json()["code"] == "bad_request"
    use_fake(monkeypatch, fail=Exception("1008 API key not valid. Please pass a valid API key."))
    with c.websocket_connect("/ws/mentor", headers=ORIGIN) as ws:
        ws.send_text(json.dumps({**START, "token": tok}))
        assert ws.receive_json()["code"] == "gemini_auth"
        assert ws.receive_json()["type"] == "ended"
    assert deps.get_mentor_ledger().active == 0  # the slot was given back


def test_ledger_limits():
    led = UsageLedger(per_client_s=60, total_s=100, max_concurrent=1)
    assert led.acquire("a") == 60
    with pytest.raises(Exception) as e:
        led.acquire("b")
    assert e.value.code == "mentor_busy"
    led.release("a", 50)
    assert led.remaining("a") == 10 and led.remaining("b") == 50
    with pytest.raises(Exception) as e:
        led.acquire("a")
    assert e.value.code == "mentor_daily_limit"


def test_mentor_off_without_code_and_free_minute(monkeypatch):
    monkeypatch.setenv("MENTOR_ACCESS_CODE", "")
    monkeypatch.setenv("MENTOR_FREE_DAILY_SEC", "0")
    get_settings.cache_clear(); deps.get_mentor_access.cache_clear(); deps.get_mentor_ledger.cache_clear()
    c = TestClient(app)
    assert c.get("/api/mentor/status").json()["enabled"] is False
    assert c.post("/api/mentor/unlock", json={"code": "x"}).json()["error"]["code"] == "mentor_off"


def test_free_minute_without_code(monkeypatch):
    """No code: one free minute a day per device; then 'mentor_free_used'. The paid tier keeps its own minutes."""
    use_fake(monkeypatch)
    c = TestClient(app)
    with c.websocket_connect("/ws/mentor", headers=ORIGIN) as ws:
        ws.send_text(json.dumps(START))                          # no token at all
        ready = ws.receive_json()
        assert ready["tier"] == "free" and ready["max_s"] == 60
        ws.send_text(json.dumps({"type": "stop"}))
        while True:
            raw = ws.receive()
            if raw.get("text") and (m := json.loads(raw["text"]))["type"] == "ended":
                break
        assert m["tier"] == "free" and m["left_today"] <= 60
    led = deps.get_mentor_ledger()
    led.release("testclient", 50, "free")                        # pretend 50 more seconds were spoken
    led.active += 1                                              # (release above gave back a slot it never took)
    with c.websocket_connect("/ws/mentor", headers=ORIGIN) as ws:
        ws.send_text(json.dumps({**START, "token": ""}))
        assert ws.receive_json()["code"] == "mentor_free_used"
        assert ws.receive_json()["type"] == "ended"
    st = c.get("/api/mentor/status").json()
    assert st["free"]["left_today_s"] < 15 and st["paid"]["left_today_s"] == 900
    tok = token(c)
    with c.websocket_connect("/ws/mentor", headers=ORIGIN) as ws:  # the code still opens the paid minutes
        ws.send_text(json.dumps({**START, "token": tok}))
        assert ws.receive_json()["tier"] == "paid"
        ws.send_text(json.dumps({"type": "stop"}))


def test_paid_off_free_on(monkeypatch):
    monkeypatch.setenv("MENTOR_ACCESS_CODE", "")
    get_settings.cache_clear(); deps.get_mentor_access.cache_clear(); deps.get_mentor_ledger.cache_clear()
    c = TestClient(app)
    st = c.get("/api/mentor/status").json()
    assert st["enabled"] and st["free"]["available"] and not st["paid"]["available"]
    assert c.post("/api/mentor/unlock", json={"code": "x"}).json()["error"]["code"] == "mentor_paid_off"


def test_ledger_tiers():
    led = UsageLedger(per_client_s=900, total_s=1000, max_concurrent=3, free_per_client_s=60, free_total_s=100)
    assert led.acquire("a", "free") == 60
    led.release("a", 60, "free")
    with pytest.raises(Exception) as e:
        led.acquire("a", "free")
    assert e.value.code == "mentor_free_used"
    assert led.remaining("a", "paid") == 900                    # paid minutes are separate
    led.acquire("b", "free"); led.release("b", 45, "free")
    assert led.remaining("c", "free") == 0                      # all free users together: 100 s
    with pytest.raises(Exception) as e:
        led.acquire("c", "free")
    assert e.value.code == "mentor_daily_limit"
    assert led.remaining("c", "paid") == 895                    # the overall cap counts both tiers


def test_prompt_and_errors():
    p = system_instruction("en", "kk", "easy", "free", "football")
    assert "<topic>football</topic>" in p and "suitable for teenagers" in p and "never guess" in p
    assert map_live_error(Exception("RESOURCE_EXHAUSTED quota")).code == "rate_limited"
    assert map_live_error(Exception("models/x is not found")).code == "gemini_model"
