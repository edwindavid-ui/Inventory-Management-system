"""Low-overhead, privacy-safe request and SQL timing for the Cloudflare Worker.

Only route templates, method, status and durations are emitted. No headers,
tokens, query parameters, SQL text, parameters, user IDs or request bodies.
"""
from __future__ import annotations

import contextvars
import json
import logging
import time

from sqlalchemy import event

logger = logging.getLogger("inventory.telemetry")
_current_metrics = contextvars.ContextVar("inventory_request_metrics", default=None)
_attached_engines: set[int] = set()


def _attach_sql_timing(engine) -> None:
    engine_key = id(engine)
    if engine_key in _attached_engines:
        return
    _attached_engines.add(engine_key)

    @event.listens_for(engine, "before_cursor_execute")
    def _before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        metrics = _current_metrics.get()
        if metrics is not None:
            stack = metrics.setdefault("_sql_started", [])
            stack.append(time.perf_counter_ns())

    @event.listens_for(engine, "after_cursor_execute")
    def _after_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        metrics = _current_metrics.get()
        if metrics is not None:
            stack = metrics.get("_sql_started", [])
            if stack:
                metrics["sql_ms"] += (time.perf_counter_ns() - stack.pop()) / 1_000_000
                metrics["sql_count"] += 1


class RequestTelemetryASGIMiddleware:
    """Record one compact timing event for each completed HTTP request."""

    def __init__(self, application):
        self.application = application

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            await self.application(scope, receive, send)
            return

        started = time.perf_counter_ns()
        metrics = {"sql_ms": 0.0, "sql_count": 0}
        token = _current_metrics.set(metrics)
        status_code = 500
        response_start_ms = None
        response_complete_ms = None

        try:
            # Hyperdrive configures the engine before this inner ASGI app runs.
            try:
                from database import engine
                if engine is not None:
                    _attach_sql_timing(engine)
            except Exception:
                # Telemetry must never make a request fail.
                pass

            async def send_with_status(message):
                nonlocal status_code, response_start_ms, response_complete_ms
                message_type = message.get("type")
                if message_type == "http.response.start":
                    status_code = int(message.get("status", 500))
                    response_start_ms = (time.perf_counter_ns() - started) / 1_000_000
                await send(message)
                if message_type == "http.response.body" and not message.get("more_body", False):
                    response_complete_ms = (time.perf_counter_ns() - started) / 1_000_000

            await self.application(scope, receive, send_with_status)
        finally:
            elapsed_ms = (time.perf_counter_ns() - started) / 1_000_000
            route = scope.get("route")
            route_template = getattr(route, "path", None) or "unmatched"
            record = {
                "event": "http_request_timing",
                "method": scope.get("method", "UNKNOWN"),
                "route": route_template,
                "status": status_code,
                "duration_ms": round(elapsed_ms, 2),
                "sql_ms": round(metrics["sql_ms"], 2),
                "sql_count": metrics["sql_count"],
                # Time until response headers are emitted approximates app-side
                # work plus middleware/DB waits; body time is reported separately.
                "response_start_ms": round(response_start_ms, 2) if response_start_ms is not None else None,
                "response_stream_ms": round(max(0.0, response_complete_ms - response_start_ms), 2)
                    if response_start_ms is not None and response_complete_ms is not None else None,
            }
            try:
                print(json.dumps(record, separators=(",", ":"), sort_keys=True), flush=True)
            except Exception:
                pass
            _current_metrics.reset(token)
