"""Cloudflare Python Worker entrypoint for the existing FastAPI application."""
from workers import asgi

from database import configure_hyperdrive
from maiin import app


class HyperdriveASGIMiddleware:
    """Initialize the request isolate's SQLAlchemy engine from its Hyperdrive binding."""

    def __init__(self, application):
        self.application = application

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            env = scope.get("env")
            binding = getattr(env, "HYPERDRIVE", None) if env is not None else None
            try:
                configure_hyperdrive(binding)
            except Exception:
                from workers import Response

                response = Response(
                    "Database binding is not configured",
                    status=503,
                    headers={"content-type": "text/plain; charset=utf-8"},
                )
                await response(scope, receive, send)
                return

        await self.application(scope, receive, send)


Default = asgi.entrypoint(HyperdriveASGIMiddleware(app))
