"""PostgreSQL integration checks for order stock reservation and lifecycle safety.

Run only against the disposable PostgreSQL service created by Backend CI, using
the non-owner inventory_app_ci role after tenant migrations and grants complete.
"""
from __future__ import annotations

import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

os.environ.setdefault(
    "JWT_SECRET_KEY",
    "postgres-order-ci-secret-00000000000000000000000000000000",
)

import httpx
from fastapi.testclient import TestClient

import maiin


def main() -> None:
    from database import engine

    if engine.dialect.name != "postgresql":
        raise AssertionError("Order safety integration checks require PostgreSQL")

    suffix = uuid.uuid4().hex[:10]

    async def allow_rate_limit(*args, **kwargs):
        return True, 0

    original_rate_limit = maiin.enforce_rate_limit
    original_paystack_key = maiin.PAYSTACK_SECRET_KEY
    maiin.enforce_rate_limit = allow_rate_limit
    maiin.PAYSTACK_SECRET_KEY = "sk_test_order_ci"

    def fake_paystack_initialize(url, **kwargs):
        return httpx.Response(
            200,
            request=httpx.Request("POST", url),
            json={
                "status": True,
                "data": {
                    "authorization_url": "https://checkout.paystack.com/order-ci",
                    "access_code": "order_ci_access_code",
                },
            },
        )

    try:
        with TestClient(maiin.app) as client:
            registered = client.post("/auth/register", json={
                "business_name": f"Order Safety {suffix}",
                "business_slug": f"order-safety-{suffix}",
                "email": f"order-safety-{suffix}@example.com",
                "password": "postgres-order-ci-password",
            })
            assert registered.status_code == 201, registered.text
            headers = {
                "Authorization": f"Bearer {registered.json()['access_token']}"
            }

            category = client.post("/categories", json={
                "name": f"Order Category {suffix}",
            }, headers=headers)
            assert category.status_code in (200, 201), category.text

            product = client.post("/products", json={
                "name": f"Race Stock {suffix}",
                "quantity": 10,
                "price": 1250.00,
                "category_id": category.json()["id"],
            }, headers=headers)
            assert product.status_code == 201, product.text
            product_id = product.json()["id"]

            customer = client.post("/customers", json={
                "full_name": f"Order Customer {suffix}",
                "email": f"order-customer-{suffix}@example.com",
            }, headers=headers)
            assert customer.status_code == 201, customer.text
            customer_id = customer.json()["id"]

            orders = []
            for _ in range(2):
                response = client.post(
                    "/orders", json={"customer_id": customer_id}, headers=headers
                )
                assert response.status_code == 201, response.text
                orders.append(response.json()["id"])

            # Two different orders concurrently attempt to reserve seven units
            # from ten. The conditional UPDATE must allow only one reservation.
            def reserve(order_id: int):
                return client.post(
                    f"/orders/{order_id}/items",
                    json={"product_id": product_id, "quantity": 7},
                    headers=headers,
                )

            with ThreadPoolExecutor(max_workers=2) as executor:
                responses = list(executor.map(reserve, orders))

            assert sorted(response.status_code for response in responses) == [201, 400], [
                (response.status_code, response.text) for response in responses
            ]
            winner_index = next(
                index for index, response in enumerate(responses)
                if response.status_code == 201
            )
            winning_order_id = orders[winner_index]
            item_id = responses[winner_index].json()["id"]

            inventory = client.get(f"/products/{product_id}", headers=headers)
            assert inventory.status_code == 200, inventory.text
            assert inventory.json()["quantity"] == 3, inventory.json()

            # Reducing the order quantity returns the difference to stock.
            reduced = client.patch(
                f"/orders/{winning_order_id}/items/{item_id}",
                json={"quantity": 2},
                headers=headers,
            )
            assert reduced.status_code == 200, reduced.text
            assert reduced.json()["quantity"] == 2

            inventory = client.get(f"/products/{product_id}", headers=headers)
            assert inventory.json()["quantity"] == 8, inventory.json()

            # Cancelling an unpaid order restores the remaining reservation.
            cancelled = client.patch(
                f"/orders/{winning_order_id}/status",
                json={"status": "cancelled"},
                headers=headers,
            )
            assert cancelled.status_code == 200, cancelled.text
            assert cancelled.json()["status"] == "cancelled"

            inventory = client.get(f"/products/{product_id}", headers=headers)
            assert inventory.json()["quantity"] == 10, inventory.json()

            # A pending payment freezes order contents and cancellation until
            # the provider attempt is resolved.
            pending_order = client.post(
                "/orders", json={"customer_id": customer_id}, headers=headers
            )
            assert pending_order.status_code == 201, pending_order.text
            pending_order_id = pending_order.json()["id"]
            pending_item = client.post(
                f"/orders/{pending_order_id}/items",
                json={"product_id": product_id, "quantity": 1},
                headers=headers,
            )
            assert pending_item.status_code == 201, pending_item.text

            with patch("httpx.post", side_effect=fake_paystack_initialize):
                initialized = client.post(
                    "/payments/initialize",
                    json={"order_id": pending_order_id},
                    headers=headers,
                )
            assert initialized.status_code == 200, initialized.text

            blocked_cancel = client.patch(
                f"/orders/{pending_order_id}/status",
                json={"status": "cancelled"},
                headers=headers,
            )
            assert blocked_cancel.status_code == 409, blocked_cancel.text

            blocked_update = client.patch(
                f"/orders/{pending_order_id}/items/{pending_item.json()['id']}",
                json={"quantity": 2},
                headers=headers,
            )
            assert blocked_update.status_code == 409, blocked_update.text

        print(
            "PostgreSQL order checks passed: concurrent stock reservation, "
            "quantity adjustment, cancellation restoration, and pending-payment locks."
        )
    finally:
        maiin.enforce_rate_limit = original_rate_limit
        maiin.PAYSTACK_SECRET_KEY = original_paystack_key
        engine.dispose()


if __name__ == "__main__":
    main()
