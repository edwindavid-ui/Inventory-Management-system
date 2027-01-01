import asyncio
import json
from types import SimpleNamespace

from sqlalchemy import create_engine, text

from request_telemetry import (
    RequestTelemetryASGIMiddleware,
    _attach_sql_timing,
    _current_metrics,
)


def test_sql_timing_counts_queries_without_recording_sql_or_parameters():
    engine = create_engine("sqlite://")
    _attach_sql_timing(engine)
    metrics = {"sql_ms": 0.0, "sql_count": 0}
    token = _current_metrics.set(metrics)
    try:
        with engine.connect() as connection:
            connection.execute(text("SELECT :secret"), {"secret": "must-not-be-logged"})
    finally:
        _current_metrics.reset(token)
        engine.dispose()

    assert metrics["sql_count"] == 1
    assert metrics["sql_ms"] >= 0


def test_request_telemetry_logs_route_template_not_query_string(capsys):
    async def application(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/products",
        "query_string": b"email=private@example.com&token=secret",
        "route": SimpleNamespace(path="/products"),
    }

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    sent = []

    async def send(message):
        sent.append(message)

    asyncio.run(RequestTelemetryASGIMiddleware(application)(scope, receive, send))

    record = json.loads(capsys.readouterr().out)
    assert record["event"] == "http_request_timing"
    assert record["method"] == "GET"
    assert record["route"] == "/products"
    assert record["status"] == 200
    assert record["duration_ms"] >= 0
    assert record["sql_count"] == 0
    assert record["response_start_ms"] is not None
    assert record["response_stream_ms"] is not None
    assert record["response_start_ms"] >= 0
    assert record["response_stream_ms"] >= 0
    assert "private@example.com" not in json.dumps(record)
    assert "secret" not in json.dumps(record)
    assert sent[0]["status"] == 200
