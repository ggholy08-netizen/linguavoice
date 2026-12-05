"""AI mentor endpoints (Gemini Live, beta).

GET  /api/mentor/status   → is the mentor on, the free and the paid (beta) tier: seconds left today for this device
POST /api/mentor/unlock   → {code} → a signed pass the browser keeps instead of the code (paid tier)

Free tier: no code, MENTOR_FREE_DAILY_SEC a day per device. Paid tier: a valid pass, MENTOR_DAILY_MIN_PER_CLIENT.
WS   /ws/mentor           → the live conversation (protocol below)

Client → server: first a JSON {"type":"start", "token" (empty = free tier), "learn", "know", "level", "mode", "voice", "topic"};
then binary frames of raw 16-bit PCM, 16 kHz, mono (the microphone); JSON {"type":"text","text"} to type a line;
{"type":"audio_end"} when the microphone is paused; {"type":"stop"} to finish.
Server → client: {"type":"ready","max_s","tier"}; binary frames of raw 16-bit PCM, 24 kHz, mono (the mentor's voice);
{"type":"user","text"} / {"type":"ai","text"} transcript pieces; {"type":"interrupted"}; {"type":"turn_complete"};
{"type":"error","code","message"}; finally {"type":"ended","reason","seconds","left_today"}.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time

from fastapi import APIRouter, Request, WebSocket
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from google.genai import types
from starlette.websockets import WebSocketDisconnect, WebSocketState

from .. import deps
from ..config import get_settings
from ..security import client_key, origin_allowed
from ..services.mentor_service import MentorError, VOICES, build_config, map_live_error, validate_start

log = logging.getLogger("linguavoice.mentor")
router = APIRouter(tags=["mentor"])

MAX_AUDIO_FRAME = 64_000   # bytes; the app sends 100 ms = 3 200 bytes
MAX_TEXT = 500


def _err(code: str, message: str, status: int) -> JSONResponse:
    return JSONResponse({"error": {"code": code, "message": message}}, status_code=status)


def _enabled() -> tuple[bool, str]:
    s = get_settings()
    if not deps.get_mentor_access().enabled and not deps.get_mentor_ledger().free_enabled:
        return False, "mentor_off"
    if not (s.gemini_live_api_key or s.gemini_api_key):
        return False, "server_misconfigured"
    return True, ""


@router.get("/api/mentor/status")
async def status(request: Request):
    s = get_settings()
    on, why = _enabled()
    ledger, client = deps.get_mentor_ledger(), client_key(request, s)
    paid_on = on and deps.get_mentor_access().enabled
    free_on = on and ledger.free_enabled
    return {
        "enabled": on, "reason": why or None, "needs_code": not free_on, "beta": True,
        "model": s.gemini_live_model if on else None,
        # paid (beta) tier: needs the access code once
        "paid": {"available": paid_on, "daily_s": s.mentor_daily_min_per_client * 60,
                 "session_max_s": s.mentor_session_max_min * 60,
                 "left_today_s": ledger.remaining(client, "paid") if paid_on else 0},
        # free tier: no code
        "free": {"available": free_on, "daily_s": ledger.free_per_client_s,
                 "left_today_s": ledger.remaining(client, "free") if free_on else 0},
        # kept for older pages: the paid tier's numbers
        "session_max_s": s.mentor_session_max_min * 60,
        "left_today_s": ledger.remaining(client, "paid") if paid_on else 0,
        "voices": [{"name": n, "gender": g} for n, g in VOICES.items()],
    }


class UnlockRequest(BaseModel):
    code: str


@router.post("/api/mentor/unlock")
async def unlock(req: UnlockRequest, request: Request):
    s = get_settings()
    if not deps.get_unlock_limiter().allow(client_key(request, s)):
        return _err("rate_limited", "Too many attempts", 429)
    on, why = _enabled()
    if not on or not deps.get_mentor_access().enabled:
        return _err(why or "mentor_paid_off", "Paid mentor access is not enabled on this server", 403)
    if len(req.code) > 100 or not deps.get_mentor_access().check_code(req.code):
        return _err("bad_code", "Wrong access code", 403)
    token, exp = deps.get_mentor_access().issue()
    return {"token": token, "expires": exp}


class _Out:
    """Serialises sends to the browser: three tasks write to the same socket."""

    def __init__(self, ws: WebSocket):
        self.ws, self.lock, self.closed = ws, asyncio.Lock(), False

    async def json(self, obj: dict) -> None:
        await self._send(text=json.dumps(obj, ensure_ascii=False))

    async def bytes(self, data: bytes) -> None:
        await self._send(data=data)

    async def _send(self, text: str | None = None, data: bytes | None = None) -> None:
        if self.closed:
            return
        async with self.lock:
            try:
                if text is not None:
                    await self.ws.send_text(text)
                else:
                    await self.ws.send_bytes(data)
            except Exception:
                self.closed = True


@router.websocket("/ws/mentor")
async def mentor_ws(ws: WebSocket):
    s = get_settings()
    if not origin_allowed(ws.headers.get("origin"), s):
        await ws.close(code=1008)
        return
    await ws.accept()
    out = _Out(ws)
    client = client_key(ws, s)
    ledger = deps.get_mentor_ledger()
    acquired, started, reason, tier = False, 0.0, "closed", "free"
    try:
        # ---- 1. the start message (within 10 s)
        try:
            raw = await asyncio.wait_for(ws.receive_text(), 10)
            start = json.loads(raw)
            if not isinstance(start, dict) or start.get("type") != "start":
                raise ValueError
        except (asyncio.TimeoutError, ValueError, json.JSONDecodeError, KeyError):
            raise MentorError("bad_request", "Expected a start message")
        on, why = _enabled()
        if not on:
            raise MentorError(why, "The mentor is not enabled on this server", 403)
        if not deps.get_limiter().allow(client):
            raise MentorError("rate_limited", "Too many requests", 429)
        token = str(start.get("token") or "")
        if token:  # paid tier: the pass must be valid (a stale pass is dropped by the app, which then offers the free tier)
            if not deps.get_mentor_access().valid(token):
                raise MentorError("bad_code", "Access code required", 403)
            tier = "paid"
        elif not ledger.free_enabled:
            raise MentorError("bad_code", "Access code required", 403)
        opts = validate_start(start)

        # ---- 2. minutes and a slot
        left = ledger.acquire(client, tier)
        acquired = True
        max_s = int(min(left, s.mentor_session_max_min * 60))

        # ---- 3. open Gemini Live
        connect = deps.get_live_connect()
        config = build_config(**opts)
        try:
            cm = connect(s.gemini_live_model, config)
            session = await asyncio.wait_for(cm.__aenter__(), 20)
        except MentorError:
            raise
        except Exception as e:  # noqa: BLE001 — every connect failure becomes a clear error code
            log.warning("Gemini Live connect failed: %s", str(e)[:300])
            raise map_live_error(e) from e
        started = time.monotonic()
        log.info("Mentor session started (%s, %s→%s, %s, %s, max %ss)", tier, opts["know"], opts["learn"], opts["level"], opts["mode"], max_s)
        try:
            await out.json({"type": "ready", "max_s": max_s, "voice": opts["voice"], "tier": tier})
            # Gemini speaks first: a short greeting, as the system instruction asks.
            await session.send_realtime_input(text="(The learner has joined. Greet them now.)")
            reason = await _pump(ws, out, session, max_s)
        finally:
            try:
                await cm.__aexit__(None, None, None)
            except Exception:  # noqa: BLE001
                pass
    except MentorError as e:
        reason = "error"
        await out.json({"type": "error", "code": e.code, "message": e.message})
    except WebSocketDisconnect:
        reason = "client_left"
    except Exception as e:  # noqa: BLE001
        log.exception("Mentor session crashed")
        reason = "error"
        me = map_live_error(e)
        await out.json({"type": "error", "code": me.code, "message": me.message})
    finally:
        used = time.monotonic() - started if started else 0.0
        if acquired:
            ledger.release(client, used, tier)
        await out.json({"type": "ended", "reason": reason, "seconds": round(used), "tier": tier,
                        "left_today": ledger.remaining(client, tier)})
        if ws.application_state != WebSocketState.DISCONNECTED:
            try:
                await ws.close()
            except Exception:  # noqa: BLE001
                pass
        if started:
            log.info("Mentor session ended: %s after %.0fs", reason, used)


async def _pump(ws: WebSocket, out: _Out, session, max_s: int) -> str:
    """Runs browser→Gemini, Gemini→browser and the clock until one of them ends. Returns the reason."""

    async def upstream() -> str:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                return "client_left"
            data = msg.get("bytes")
            if data is not None:
                if len(data) > MAX_AUDIO_FRAME or len(data) % 2:
                    continue  # not our 16-bit PCM: ignore
                await session.send_realtime_input(audio=types.Blob(data=data, mime_type="audio/pcm;rate=16000"))
                continue
            try:
                m = json.loads(msg.get("text") or "{}")
            except json.JSONDecodeError:
                continue
            kind = m.get("type") if isinstance(m, dict) else None
            if kind == "stop":
                return "stopped"
            if kind == "text":
                text = " ".join(str(m.get("text", "")).split())[:MAX_TEXT]
                if text:
                    await session.send_realtime_input(text=text)
            elif kind == "audio_end":
                await session.send_realtime_input(audio_stream_end=True)
            elif kind == "ping":
                await out.json({"type": "pong"})

    async def downstream() -> str:
        while True:
            got = 0
            async for msg in session.receive():
                got += 1
                if getattr(msg, "go_away", None):
                    return "server_time_limit"
                sc = msg.server_content
                if not sc:
                    continue
                if sc.model_turn and sc.model_turn.parts:
                    for part in sc.model_turn.parts:
                        blob = part.inline_data
                        if blob and blob.data and (blob.mime_type or "").startswith("audio/"):
                            await out.bytes(blob.data)
                if sc.input_transcription and sc.input_transcription.text:
                    await out.json({"type": "user", "text": sc.input_transcription.text})
                if sc.output_transcription and sc.output_transcription.text:
                    await out.json({"type": "ai", "text": sc.output_transcription.text})
                if sc.interrupted:
                    await out.json({"type": "interrupted"})
                if sc.turn_complete:
                    await out.json({"type": "turn_complete"})
            if got == 0:  # the Live connection was closed by Google
                return "server_closed"

    async def clock() -> str:
        warn = min(20, max_s // 3)  # a 60-second free lesson gets its warning 20 s before the end
        await asyncio.sleep(max(1, max_s - warn))
        await out.json({"type": "time_warning", "left_s": warn})
        await asyncio.sleep(warn)
        return "time_limit"

    tasks = [asyncio.create_task(upstream()), asyncio.create_task(downstream()), asyncio.create_task(clock())]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        task = done.pop()
        exc = task.exception()
        if exc is not None:
            raise exc
        return task.result()
    finally:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
