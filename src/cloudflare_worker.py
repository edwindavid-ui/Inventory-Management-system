"""Cloudflare Python Worker entrypoint for the existing FastAPI application."""
import asyncio
import os

from workers import asgi, env

# Cloudflare exposes vars and secrets on the Worker env binding, not through
# os.environ. Mirror only the application settings before importing FastAPI,
# because maiin.py and auth_security.py read several settings at import time.
_APPLICATION_ENV_KEYS = (
    "APP_ENV",
    "CLOUDFLARE_WORKERS",
    "TRUST_PROXY_HEADERS",
    "JWT_SECRET_KEY",
    "ACCESS_TOKEN_MINUTES",
    "REFRESH_TOKEN_DAYS",
    "LEGACY_TENANT_CLAIM_SECRET",
    "PAYSTACK_SECRET_KEY",
    "PAYSTACK_WEBHOOK_SECRET",
    "PAYSTACK_WEBHOOK_SECRET_PREVIOUS",
    "CORS_ALLOWED_ORIGINS",
    "BUSINESS_BILLING_ENABLED",
    "REDIS_URL",
)
for _key in _APPLICATION_ENV_KEYS:
    _value = getattr(env, _key, None)
    if _value is not None:
        os.environ[_key] = str(_value)

from database import configure_hyperdrive
from maiin import app


_database_operation_lock = asyncio.Lock()


class HyperdriveASGIMiddleware:
    """Initialize Hyperdrive and pass a per-isolate lock to DB-aware middleware."""

    def __init__(self, application):
        self.application = application

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope.get("path") not in {"/", "/health"}:
            worker_env = scope.get("env")
            binding = getattr(worker_env, "HYPERDRIVE", None) if worker_env is not None else None

            # Readiness is a short asyncpg/Hyperdrive probe, not an ORM request.
            # Keep it independent of the synchronous SQLAlchemy lock so health
            # checks can run concurrently without blocking tenant API traffic.
            if scope.get("path") == "/ready":
                if binding is None:
                    from starlette.responses import PlainTextResponse
                    response = PlainTextResponse("Database binding is not configured", status_code=503)
                    await response(scope, receive, send)
                    return
                scope["hyperdrive"] = binding
                await self.application(scope, receive, send)
                return

            # SQLAlchemy remains synchronous and is serialized for Cloudflare's
            # Python Worker runtime. RLS and tenant-scoped ORM behavior are unchanged.
            try:
                configure_hyperdrive(binding)
            except Exception:
                from starlette.responses import PlainTextResponse

                response = PlainTextResponse(
                    "Database binding is not configured",
                    status_code=503,
                )
                await response(scope, receive, send)
                return

            # Synchronous SQLAlchemy/Hyperdrive operations are not safe to run
            # concurrently inside a Python Worker isolate. Serialize the full
            # ASGI request lifetime (including response completion), not only
            # call_next() in BaseHTTPMiddleware: call_next returns a streaming
            # response before its body is fully sent, which otherwise releases
            # the lock too early and allows overlapping ORM work.
            async with _database_operation_lock:
                await self.application(scope, receive, send)
            return

        await self.application(scope, receive, send)


Default = asgi.entrypoint(HyperdriveASGIMiddleware(app))
