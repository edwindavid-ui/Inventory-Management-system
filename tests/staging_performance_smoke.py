"""Measure authenticated staging API latency without touching production data.

The script creates one deterministic, staging-only benchmark tenant on first run.
Its password is derived from the deployment secret and is never printed.
"""
from concurrent.futures import ThreadPoolExecutor, as_completed
from hashlib import sha256
import json
import math
import os
import statistics
import time
import urllib.error
import urllib.request

BASE = os.environ["STAGING_API_URL"].rstrip("/")
JWT_SECRET = os.environ.get("JWT_SECRET_KEY", "")
if len(JWT_SECRET) < 32:
    raise SystemExit("JWT_SECRET_KEY is unavailable or too short for staging benchmark authentication")

EMAIL = "staging-performance@inventory.example.com"
SLUG = "staging-performance-check"
PASSWORD = "Perf-" + sha256((JWT_SECRET + ":staging-performance-check").encode()).hexdigest()[:48]


def call(path, *, method="GET", payload=None, token=None):
    data = None if payload is None else json.dumps(payload).encode()
    headers = {"Accept": "application/json", "User-Agent": "inventory-authenticated-performance-smoke/1.0"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            body = response.read()
            status = response.status
    except urllib.error.HTTPError as exc:
        body = exc.read()
        status = exc.code
    elapsed_ms = (time.perf_counter() - started) * 1000
    try:
        decoded = json.loads(body.decode("utf-8")) if body else {}
    except (UnicodeDecodeError, json.JSONDecodeError):
        decoded = {"detail": body.decode("utf-8", "replace")[:300]}
    return status, decoded, elapsed_ms


def authenticate():
    registration = {
        "business_name": "Staging Performance Check",
        "business_slug": SLUG,
        "email": EMAIL,
        "password": PASSWORD,
    }
    status, body, _ = call("/auth/register", method="POST", payload=registration)
    if status == 201:
        return body["access_token"]
    if status != 409:
        raise SystemExit(f"Could not provision the staging benchmark identity: HTTP {status}: {body}")

    status, body, _ = call(
        "/auth/login",
        method="POST",
        payload={"email": EMAIL, "business_slug": SLUG, "password": PASSWORD},
    )
    if status != 200 or not body.get("access_token"):
        raise SystemExit(f"Could not authenticate the existing staging benchmark identity: HTTP {status}: {body}")
    return body["access_token"]


def percentile(values, fraction):
    ordered = sorted(values)
    return ordered[max(0, math.ceil(len(ordered) * fraction) - 1)]


def main():
    token = authenticate()
    routes = (
        "/products?skip=0&limit=50",
        "/orders?skip=0&limit=10",
        "/analytics/dashboard",
        "/analytics/sales?period=day&days=30",
    )
    print("Authenticated staging benchmark identity: ready (credentials redacted)")

    for path in routes:
        status, body, _ = call(path, token=token)
        if status != 200:
            raise SystemExit(f"Authenticated endpoint smoke test failed: {path} returned HTTP {status}: {body}")

        sequential = []
        for _ in range(8):
            status, body, elapsed = call(path, token=token)
            if status != 200:
                raise SystemExit(f"{path} sequential request failed: HTTP {status}: {body}")
            sequential.append(elapsed)

        concurrent = []
        failures = []
        batch_started = time.perf_counter()
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(call, path, token=token) for _ in range(8)]
            for future in as_completed(futures):
                status, body, elapsed = future.result()
                if status != 200:
                    failures.append(f"HTTP {status}: {body}")
                else:
                    concurrent.append(elapsed)
        batch_seconds = time.perf_counter() - batch_started

        print(
            f"{path}: sequential 8/8; "
            f"p50={percentile(sequential, 0.50):.1f}ms; "
            f"p95={percentile(sequential, 0.95):.1f}ms; "
            f"p99={percentile(sequential, 0.99):.1f}ms; "
            f"max={max(sequential):.1f}ms"
        )
        if concurrent:
            print(
                f"{path}: concurrent {len(concurrent)}/8 at concurrency=2; "
                f"throughput={len(concurrent) / batch_seconds:.1f} req/s; "
                f"p50={percentile(concurrent, 0.50):.1f}ms; "
                f"p95={percentile(concurrent, 0.95):.1f}ms; "
                f"p99={percentile(concurrent, 0.99):.1f}ms; "
                f"max={max(concurrent):.1f}ms"
            )
        if failures:
            raise SystemExit(f"{path} concurrent test failed: {failures[:3]}")
        if percentile(sequential, 0.95) > 1500 or percentile(concurrent, 0.95) > 1500:
            print(f"::warning::{path} p95 exceeds the 1500ms staging watch threshold")

    print("Authenticated route benchmark completed. All tested requests returned HTTP 200.")


if __name__ == "__main__":
    main()
