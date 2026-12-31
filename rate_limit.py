"""Distributed Redis rate limiting with a development-only local fallback."""
import asyncio
import os
import time
from collections import defaultdict

from redis.asyncio import Redis
from redis.exceptions import RedisError

_redis: Redis | None = None
_memory_hits: dict[str, list[float]] = defaultdict(list)
_memory_lock = asyncio.Lock()


def _redis_client() -> Redis | None:
    global _redis
    url = os.getenv("REDIS_URL")
    if not url:
        return None
    if _redis is None:
        _redis = Redis.from_url(url, encoding="utf-8", decode_responses=True)
    return _redis


async def enforce_rate_limit(key: str, *, limit: int, window_seconds: int) -> tuple[bool, int]:
    """Return (allowed, retry_after_seconds). Redis is authoritative in production."""
    production = os.getenv("APP_ENV", "development").lower() == "production"
    client = _redis_client()

    if client is not None:
        try:
            count = await client.incr(key)
            if count == 1:
                await client.expire(key, window_seconds)
            ttl = await client.ttl(key)
            return count <= limit, max(1, ttl)
        except RedisError:
            if production:
                return False, window_seconds

    elif production:
        # Never silently fall back to per-process limits in a multi-worker deployment.
        return False, window_seconds

    now = time.monotonic()
    cutoff = now - window_seconds
    async with _memory_lock:
        hits = _memory_hits[key]
        while hits and hits[0] <= cutoff:
            hits.pop(0)
        if len(hits) >= limit:
            retry_after = max(1, int(window_seconds - (now - hits[0])))
            return False, retry_after
        hits.append(now)
        return True, 0
