"""Distributed Redis rate limiting with a development-only local fallback."""
import asyncio
import os
import ipaddress
import time
from collections import defaultdict
from typing import Any

try:
    from redis.asyncio import Redis
    from redis.exceptions import RedisError
except ImportError:  # Cloudflare staging uses the bounded in-isolate fallback.
    Redis = None

    class RedisError(Exception):
        pass

_redis: Any | None = None
_memory_hits: dict[str, list[float]] = defaultdict(list)
_memory_lock = asyncio.Lock()


def get_client_ip(request) -> str:
    """Trust Cloudflare's client IP header only behind a locked-down trusted proxy."""
    if os.getenv("TRUST_PROXY_HEADERS", "false").strip().lower() in {"1", "true", "yes"}:
        candidate = request.headers.get("CF-Connecting-IP")
        if candidate:
            try:
                return str(ipaddress.ip_address(candidate.strip()))
            except ValueError:
                pass
    return request.client.host if request.client else "unknown"


def _redis_client() -> Any | None:
    global _redis
    url = os.getenv("REDIS_URL")
    if not url or Redis is None:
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
            result = await client.eval(
                "local count = redis.call('INCR', KEYS[1]); "
                "if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; "
                "local ttl = redis.call('TTL', KEYS[1]); "
                "return {count, ttl}",
                1,
                key,
                window_seconds,
            )
            count, ttl = int(result[0]), int(result[1])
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
        if len(_memory_hits) > 10000:
            for stored_key in list(_memory_hits):
                stored_hits = _memory_hits[stored_key]
                while stored_hits and stored_hits[0] <= cutoff:
                    stored_hits.pop(0)
                if not stored_hits:
                    _memory_hits.pop(stored_key, None)
        hits = _memory_hits[key]
        while hits and hits[0] <= cutoff:
            hits.pop(0)
        if len(hits) >= limit:
            retry_after = max(1, int(window_seconds - (now - hits[0])))
            return False, retry_after
        hits.append(now)
        return True, 0
