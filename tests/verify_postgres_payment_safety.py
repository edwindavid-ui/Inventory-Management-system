"""Exercise payment-initiation races and duplicate webhooks on PostgreSQL/RLS."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

os.environ.setdefault(
    "JWT_SECRET_KEY",
    "postgres-payment-ci-secret-00000000000000000000000000000000",
)

import httpx
from fastapi.testclient import TestClient

import maiin
from database import engine


def main() -> None:
    # The CI role is deliberately non-owner and NOBYPASSRLS. Every protected
    # request must therefore establish its tenant context correctly.
    if engine.dialect.name != "postgresql":
        raise AssertionError("This integration check must run against PostgreSQL")

    suffix = uuid.uuid4().hex[:10]
    webhook_secret = "whsec_postgres_payment_ci_secret"
    maiin.PAYSTACK_SECRET_KEY = "sk_test_postgres_payment_ci"
    maiin.PAYSTACK_WEBHOOK_SECRET = webhook_secret

    async def allow_rate_limit(*args, **kwargs):
        return True, 0

    original_rate_limit = maiin.enforce_rate_limit
    original_post = maiin.httpx.post
    maiin.enforce_rate_limit = allow_rate_limit

    provider_started = threading.Event()
    release_provider = threading.Event()
    provider_calls = {"count": 0}
    provider_lock = threading.Lock()

    def fake_paystack_initialize(url, **kwargs):
        with provider_lock:
            provider_calls["count"] += 1
        provider_started.set()
        if not release_provider.wait(timeout=20):
            raise httpx.TimeoutException("CI provider gate timed out")
        return httpx.Response(
            200,
            request=httpx.Request("POST", url),
            json={
                "status": True,
                "data": {
                    "authorization_url": "https://checkout.paystack.com/ci",
                    "access_code": "ci_access_code",
                },
            },
        )

    maiin.httpx.post = fake_paystack_initialize

    try:
        client_a = TestClient(maiin.app)
        client_b = TestClient(maiin.app)

        with client_a, client_b:
            registered = client_a.post("/auth/register", json={
                "business_name": f"Payment Race {suffix}",
                "business_slug": f"payment-race-{suffix}",
                "email": f"payment-race-{suffix}@example.com",
                "password": "postgres-payment-ci-password",
            })
            assert registered.status_code == 201, registered.text
            headers = {
                "Authorization": f"Bearer {registered.json()['access_token']}"
            }

            category = client_a.post(
                "/categories",
                json={"name": f"Race Category {suffix}"},
                headers=headers,
            )
            assert category.status_code in (200, 201), category.text

            product = client_a.post(
                "/products",
                json={
                    "name": f"Race Product {suffix}",
                    "quantity": 5,
                    "price": 25.00,
                    "category_id": category.json()["id"],
                },
                headers=headers,
            )
            assert product.status_code == 201, product.text

            customer = client_a.post(
                "/customers",
                json={
                    "full_name": f"Race Customer {suffix}",
                    "email": f"customer-{suffix}@example.com",
                },
                headers=headers,
            )
            assert customer.status_code == 201, customer.text

            order = client_a.post(
                "/orders",
                json={"customer_id": customer.json()["id"]},
                headers=headers,
            )
            assert order.status_code == 201, order.text
            order_id = order.json()["id"]

            item = client_a.post(
                f"/orders/{order_id}/items",
                json={"product_id": product.json()["id"], "quantity": 2},
                headers=headers,
            )
            assert item.status_code == 201, item.text

            # The first request persists its pending payment then waits on the
            # mocked provider. A second request for the same order must see
            # that pending row and return 409 instead of creating another charge.
            with ThreadPoolExecutor(max_workers=2) as executor:
                first = executor.submit(
                    client_a.post,
                    "/payments/initialize",
                    json={"order_id": order_id},
                    headers=headers,
                )
                assert provider_started.wait(timeout=10), "First request never reached Paystack"
                second = executor.submit(
                    client_b.post,
                    "/payments/initialize",
                    json={"order_id": order_id},
                    headers=headers,
                )
                second_response = second.result(timeout=15)
                assert second_response.status_code == 409, second_response.text
                release_provider.set()
                first_response = first.result(timeout=15)

            assert first_response.status_code == 200, first_response.text
            assert provider_calls["count"] == 1, provider_calls
            reference = first_response.json()["reference"]

            webhook_body = json.dumps({
                "event": "charge.success",
                "data": {
                    "reference": reference,
                    "status": "success",
                    "amount": 5000,
                    "currency": "NGN",
                },
            }, separators=(",", ":")).encode("utf-8")
            timestamp = str(int(time.time()))
            digest = hmac.new(
                webhook_secret.encode("utf-8"),
                timestamp.encode("ascii") + b"." + webhook_body,
                hashlib.sha512,
            ).hexdigest()
            webhook_headers = {
                "Paystack-Signature": f"t={timestamp},v1=whk_ci:{digest}",
                "Content-Type": "application/json",
            }

            # Two identical signed events race for the same payment row. Both
            # should be acknowledged, while the payment/order transition occurs once.
            with ThreadPoolExecutor(max_workers=2) as executor:
                webhook_results = list(executor.map(
                    lambda client: client.post(
                        "/payments/webhook",
                        content=webhook_body,
                        headers=webhook_headers,
                    ),
                    (client_a, client_b),
                ))

            assert all(response.status_code == 200 for response in webhook_results), [
                response.text for response in webhook_results
            ]

            order_detail = client_a.get(f"/orders/{order_id}", headers=headers)
            assert order_detail.status_code == 200, order_detail.text
            assert order_detail.json()["payment_status"] == "paid"

            payments = client_a.get("/payments", headers=headers)
            assert payments.status_code == 200, payments.text
            matching = [
                row for row in payments.json()
                if row.get("reference") == reference
            ]
            assert len(matching) == 1, matching
            assert matching[0]["status"] == "success", matching

        print("PostgreSQL payment concurrency and duplicate-webhook checks passed.")
    finally:
        release_provider.set()
        maiin.enforce_rate_limit = original_rate_limit
        maiin.httpx.post = original_post
        engine.dispose()


if __name__ == "__main__":
    main()
