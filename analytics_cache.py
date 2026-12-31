"""Tenant-aware short-lived caching for derived analytics only.

Inventory quantities and payment state are always read from PostgreSQL. This
cache must never be used as the source of truth for operational decisions.
"""
import hashlib
import json
import os
from typing import Any

try:
    from redis import Redis
    from redis.exceptions import RedisError
except ImportError:  # Analytics falls back to PostgreSQL when Redis is not configured.
    Redis = None

    class RedisError(Exception):
        pass

_client: Any | None = None


def _client_or_none() -> Any | None:
    global _client
    url = os.getenv("REDIS_URL")
    if not url or Redis is None:
        return None
    if _client is None:
        _client = Redis.from_url(
            url,
            encoding="utf-8",
            decode_responses=True,
            socket_connect_timeout=0.5,
            socket_timeout=0.5,
        )
    return _client


def _version(client: Any, tenant_id: int) -> str:
    environment = os.getenv("APP_ENV", "development").lower()
    return client.get(f"analytics:{environment}:tenant:{tenant_id}:version") or "0"


def _key(namespace: str, tenant_id: int, version: str, params: dict[str, Any]) -> str:
    canonical = json.dumps(params, sort_keys=True, separators=(",", ":"), default=str)
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    environment = os.getenv("APP_ENV", "development").lower()
    return f"analytics:{environment}:tenant:{tenant_id}:v{version}:{namespace}:{digest}"


def get_cached_analytics(namespace: str, tenant_id: int | None, params: dict[str, Any]):
    if tenant_id is None:
        return None
    client = _client_or_none()
    if client is None:
        return None
    try:
        key = _key(namespace, tenant_id, _version(client, tenant_id), params)
        raw = client.get(key)
        return json.loads(raw) if raw is not None else None
    except (RedisError, ValueError, TypeError):
        return None


def set_cached_analytics(
    namespace: str,
    tenant_id: int | None,
    params: dict[str, Any],
    value: dict[str, Any],
    *,
    ttl_seconds: int,
) -> None:
    if tenant_id is None:
        return
    client = _client_or_none()
    if client is None:
        return
    try:
        key = _key(namespace, tenant_id, _version(client, tenant_id), params)
        client.setex(key, ttl_seconds, json.dumps(value, separators=(",", ":"), default=str))
    except (RedisError, TypeError, ValueError):
        # Analytics cache failures must never break the underlying API response.
        return


def invalidate_tenant_analytics(tenant_id: int | None) -> None:
    if tenant_id is None:
        return
    client = _client_or_none()
    if client is None:
        return
    try:
        environment = os.getenv("APP_ENV", "development").lower()
        client.incr(f"analytics:{environment}:tenant:{tenant_id}:version")
    except RedisError:
        return
