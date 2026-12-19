"""Shared singletons (created once per process)."""
from __future__ import annotations

from functools import lru_cache

from .config import get_settings
from .security import RateLimiter
from .services.edge_tts_service import EdgeTTSService
from .services.gemini_service import GeminiTranslator


@lru_cache
def get_translator() -> GeminiTranslator:
    return GeminiTranslator(get_settings())


@lru_cache
def get_tts() -> EdgeTTSService:
    return EdgeTTSService(get_settings())


@lru_cache
def get_limiter() -> RateLimiter:
    return RateLimiter(get_settings().rate_limit_per_min)


@lru_cache
def get_games():
    from .services.game_service import GameService
    return GameService(get_translator())


@lru_cache
def get_mentor_access():
    from .services.mentor_service import MentorAccess
    return MentorAccess(get_settings())


@lru_cache
def get_mentor_ledger():
    from .services.mentor_service import UsageLedger
    s = get_settings()
    return UsageLedger(s.mentor_daily_min_per_client * 60, s.mentor_daily_min_total * 60, s.mentor_max_concurrent,
                       free_per_client_s=max(0, s.mentor_free_daily_s), free_total_s=max(0, s.mentor_free_daily_min_total) * 60)


@lru_cache
def get_unlock_limiter() -> RateLimiter:
    return RateLimiter(5)  # 5 code attempts per minute per client: no guessing


def get_live_connect():
    """Returns connect(model, config) -> async context manager of a Gemini Live session. Replaced in tests."""
    from google import genai
    s = get_settings()
    client = _live_client(s.gemini_live_api_key or s.gemini_api_key)
    return lambda model, config: client.aio.live.connect(model=model, config=config)


@lru_cache
def _live_client(key: str):
    from google import genai
    from google.genai import types
    # The Live (WebSocket) endpoint exists only on v1beta. Newer SDKs default to v1, which answers HTTP 404.
    return genai.Client(api_key=key, http_options=types.HttpOptions(api_version="v1beta"))
