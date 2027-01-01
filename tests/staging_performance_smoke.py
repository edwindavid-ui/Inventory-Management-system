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

EMAIL = "staging-performance-v2@inventory.example.com"
SLUG = "staging-performance-check-v2"
SEED_TAG = sha256(SLUG.encode()).hexdigest()[:10]
CATEGORY_NAME = f"Staging Performance Category {SEED_TAG}"
CUSTOMER_EMAIL = f"staging-performance-{SEED_TAG}@inventory.example.com"
RUN_TAG = os.environ.get("GITHUB_RUN_ID", "local")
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
    login_payload = {"email": EMAIL, "business_slug": SLUG, "password": PASSWORD}

    # Prefer login for an already-provisioned staging identity. Re-registering
    # on every run adds unnecessary password hashing and database work.
    status, body, _ = call("/auth/login", method="POST", payload=login_payload)
    if status == 200 and body.get("access_token"):
        return body["access_token"]
    if status not in (401, 403):
        raise SystemExit(f"Could not authenticate the staging benchmark identity: HTTP {status}: {body}")

    registration = {
        "business_name": "Staging Performance Check",
        "business_slug": SLUG,
        "email": EMAIL,
        "password": PASSWORD,
    }
    status, body, _ = call("/auth/register", method="POST", payload=registration)
    if status == 201 and body.get("access_token"):
        return body["access_token"]
    if status != 409:
        raise SystemExit(f"Could not provision the staging benchmark identity: HTTP {status}: {body}")

    status, body, _ = call("/auth/login", method="POST", payload=login_payload)
    if status != 200 or not body.get("access_token"):
        raise SystemExit(f"Could not authenticate the existing staging benchmark identity: HTTP {status}: {body}")
    return body["access_token"]


def ensure_representative_staging_data(token):
    """Seed a bounded, deterministic dataset so route timings are meaningful."""
    status, categories, _ = call("/categories?skip=0&limit=100", token=token)
    if status != 200:
        raise SystemExit(f"Could not inspect staging categories: HTTP {status}: {categories}")
    if isinstance(categories, dict):
        categories = next(
            ( categories[key] for key in ("categories", "items", "results", "data")
              if isinstance(categories.get(key), list) ),
            [value for value in categories.values() if isinstance(value, dict)],
        )
    if not isinstance(categories, list):
        raise SystemExit("Unexpected categories response shape")
    category = next(
        (row for row in categories if row.get("name") == CATEGORY_NAME),
        None,
    )
    if category is None:
        status, category, _ = call(
            "/categories",
            method="POST",
            payload={"name": CATEGORY_NAME},
            token=token,
        )
        if status not in (200, 201):
            raise SystemExit(f"Could not create staging benchmark category: HTTP {status}: {category}")
    category_id = category["id"]

    status, products, _ = call("/products?skip=0&limit=100", token=token)
    if status != 200:
        raise SystemExit(f"Could not inspect staging products: HTTP {status}: {products}")
    if isinstance(products, dict):
        products = next(
            ( products[key] for key in ("products", "items", "results", "data")
              if isinstance(products.get(key), list) ),
            [value for value in products.values() if isinstance(value, dict)],
        )
    if not isinstance(products, list):
        raise SystemExit(f"Unexpected products response shape: {type(products).__name__}")
    product_by_name = {row.get("name"): row for row in products}
    # Keep the seed bounded: the Worker has a constrained per-isolate resource
    # budget, and each synchronous ORM write incurs a Hyperdrive round trip.
    # Twenty representative products are enough to exercise pagination and
    # analytics without making the benchmark itself exhaust Worker resources.
    if not products:
        for index in range(1, 6):
            # Product names are globally unique in the legacy schema. A
            # per-workflow-run suffix prevents collisions with products seeded
            # by earlier staging tenants while keeping each run's dataset small.
            name = f"Staging Performance {SEED_TAG} {RUN_TAG} Product {index:03d}"
            if name in product_by_name:
                continue
            status, product, _ = call(
                "/products",
                method="POST",
                payload={
                    "name": name,
                    "quantity": 1000,
                    "price": 1999.0 + index,
                    "category_id": category_id,
                },
                token=token,
            )
            if status != 201:
                raise SystemExit(f"Could not seed staging product {index}: HTTP {status}: {product}")
            product_by_name[name] = product
            products.append(product)

    status, customers, _ = call("/customers?skip=0&limit=100", token=token)
    if status != 200:
        raise SystemExit(f"Could not inspect staging customers: HTTP {status}: {customers}")
    if isinstance(customers, dict):
        customers = next(
            ( customers[key] for key in ("customers", "items", "results", "data")
              if isinstance(customers.get(key), list) ),
            [value for value in customers.values() if isinstance(value, dict)],
        )
    if not isinstance(customers, list):
        raise SystemExit("Unexpected customers response shape")
    customer = next(
        (row for row in customers if row.get("email") == CUSTOMER_EMAIL),
        None,
    )
    if customer is None:
        status, customer, _ = call(
            "/customers",
            method="POST",
            payload={
                "full_name": "Staging Performance Customer",
                "email": CUSTOMER_EMAIL,
            },
            token=token,
        )
        if status != 201:
            raise SystemExit(f"Could not create staging benchmark customer: HTTP {status}: {customer}")

    status, orders, _ = call("/orders?skip=0&limit=100", token=token)
    if status != 200:
        raise SystemExit(f"Could not inspect staging orders: HTTP {status}: {orders}")
    if isinstance(orders, dict):
        orders = next(
            ( orders[key] for key in ("orders", "items", "results", "data")
              if isinstance(orders.get(key), list) ),
            [value for value in orders.values() if isinstance(value, dict)],
        )
    if not isinstance(orders, list):
        raise SystemExit("Unexpected orders response shape")
    seed_product_id = products[0]["id"] if products else product_by_name[f"Staging Performance {SEED_TAG} {RUN_TAG} Product 001"]["id"]
    for index in range(len(orders) + 1, 11):
        status, order, _ = call(
            "/orders",
            method="POST",
            payload={"customer_id": customer["id"]},
            token=token,
        )
        if status != 201:
            raise SystemExit(f"Could not seed staging order {index}: HTTP {status}: {order}")
        status, item, _ = call(
            f"/orders/{order['id']}/items",
            method="POST",
            payload={"product_id": seed_product_id, "quantity": 1},
            token=token,
        )
        if status != 201:
            raise SystemExit(f"Could not seed staging order item {index}: HTTP {status}: {item}")

    print(
        "Staging dataset ready: "
        f"{len(product_by_name)} products, {max(len(orders), 10)} orders, "
        "one customer; no production data touched."
    )


def percentile(values, fraction):
    ordered = sorted(values)
    return ordered[max(0, math.ceil(len(ordered) * fraction) - 1)]


def main():
    token = authenticate()
    ensure_representative_staging_data(token)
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
