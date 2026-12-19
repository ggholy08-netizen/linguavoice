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


LIVE_API_VERSIONS = ("v1beta", "v1alpha")  # tried in this order; the SDK's own default (v1) has no Live endpoint


class _LiveConnect:
    """Async context manager: opens a Gemini Live session, trying the next API version if Google answers 404."""

    def __init__(self, key: str, model: str, config):
        self.key, self.model, self.config, self._cm = key, model, config, None

    async def __aenter__(self):
        import logging
        log = logging.getLogger("linguavoice.mentor")
        last = None
        for version in LIVE_API_VERSIONS:
            cm = _live_client(self.key, version).aio.live.connect(model=self.model, config=self.config)
            try:
                session = await cm.__aenter__()
            except Exception as e:  # noqa: BLE001 — Google's errors vary by SDK version
                last = e
                log.warning("Gemini Live %s/%s: %s", version, self.model, str(e)[:300])
                if "404" in str(e):
                    continue  # this API version has no Live endpoint for us: try the next one
                raise
            self._cm = cm
            log.info("Gemini Live connected via %s (%s)", version, self.model)
            return session
        raise last

    async def __aexit__(self, *exc):
        if self._cm is not None:
            return await self._cm.__aexit__(*exc)
        return False


def get_live_connect():
    """Returns connect(model, config) -> async context manager of a Gemini Live session. Replaced in tests."""
    s = get_settings()
    key = s.gemini_live_api_key or s.gemini_api_key
    return lambda model, config: _LiveConnect(key, model, config)


@lru_cache
def _live_client(key: str, api_version: str = "v1beta"):
    from google import genai
    from google.genai import types
    return genai.Client(api_key=key, http_options=types.HttpOptions(api_version=api_version))
