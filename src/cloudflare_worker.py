"""Cloudflare Python Worker entrypoint for the existing FastAPI application."""
import os
from contextlib import asynccontextmanager

from workers import asgi, env

# Cloudflare Python Workers run on Pyodide/WebAssembly. Python's threading
# module is not functional there, so FastAPI's default thread-pool dispatch for
# synchronous endpoints/dependencies can fail with an unhandled Worker error.
# Keep the existing synchronous SQLAlchemy application working by executing
# those callables inline in the isolate. This is deliberately Worker-only.
# It avoids unsupported thread creation; it does NOT provide parallelism.
import fastapi.dependencies.utils as _fastapi_dependencies
import fastapi.routing as _fastapi_routing


async def _run_sync_inline(function, *args, **kwargs):
    return function(*args, **kwargs)


@asynccontextmanager
async def _contextmanager_inline(context_manager):
    """Run sync generator dependencies without AnyIO's unsupported thread pool."""
    try:
        value = context_manager.__enter__()
    except BaseException:
        raise
    try:
        yield value
    except BaseException as exc:
        if not context_manager.__exit__(type(exc), exc, exc.__traceback__):
            raise
    else:
        context_manager.__exit__(None, None, None)


async def _run_endpoint_function_inline(*, dependant, values, is_coroutine):
    if is_coroutine:
        return await dependant.call(**values)
    return dependant.call(**values)


_fastapi_routing.run_endpoint_function = _run_endpoint_function_inline
_fastapi_dependencies.run_in_threadpool = _run_sync_inline
_fastapi_dependencies.contextmanager_in_threadpool = _contextmanager_inline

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
import maiin as _maiin
from request_telemetry import RequestTelemetryASGIMiddleware

# maiin imports run_in_threadpool directly; replace that reference too.
_maiin.run_in_threadpool = _run_sync_inline
app = _maiin.app


class HyperdriveASGIMiddleware:
    """Initialize Hyperdrive for each DB-aware request."""

    def __init__(self, application):
        self.application = application

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope.get("path") not in {"/", "/health"}:
            worker_env = scope.get("env")
            binding = getattr(worker_env, "HYPERDRIVE", None) if worker_env is not None else None

            # Readiness is a short asyncpg/Hyperdrive probe, not an ORM request.
            if scope.get("path") == "/ready":
                if binding is None:
                    from starlette.responses import PlainTextResponse
                    response = PlainTextResponse("Database binding is not configured", status_code=503)
                    await response(scope, receive, send)
                    return
                scope["hyperdrive"] = binding
                await self.application(scope, receive, send)
                return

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

            # Sync ORM calls now run inline because Pyodide does not provide
            # functional Python threads. Keep each request's Session isolated;
            # do not add global locks or share Session/connection state.
            await self.application(scope, receive, send)
            return

        await self.application(scope, receive, send)


Default = asgi.entrypoint(
    HyperdriveASGIMiddleware(RequestTelemetryASGIMiddleware(app))
)
