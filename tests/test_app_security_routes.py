import os

# Keep the integration test isolated from any developer or deployment database.
os.environ["DATABASE_URL"] = "sqlite:////tmp/inventory_saas_security_tests.db"
os.environ.setdefault("JWT_SECRET_KEY", "test-secret-that-is-at-least-32-characters-long")

import maiin
import httpx
import hashlib
import hmac
import json
import time
import models
from database import engine
from fastapi.testclient import TestClient


def test_authentication_routes_are_registered():
    route_paths = set(maiin.app.openapi()["paths"].keys())
    assert "/auth/register" in route_paths
    assert "/auth/login" in route_paths
    assert "/auth/refresh" in route_paths
    assert "/auth/logout" in route_paths
    assert "/auth/claim-legacy" in route_paths
    assert "/health" in route_paths
    assert "/ready" in route_paths


def test_webhook_remains_registered_as_public_provider_callback():
    route_paths = set(maiin.app.openapi()["paths"].keys())
    assert "/payments/webhook" in route_paths
    assert "/payments/reference/{reference}/verify" in route_paths


def test_api_requires_auth_and_isolates_business_records(monkeypatch):
    models.Base.metadata.drop_all(bind=engine)
    models.Base.metadata.create_all(bind=engine)

    with TestClient(maiin.app) as client:
        assert client.get("/health").status_code == 200
        assert client.get("/ready").status_code == 200
        preflight = client.options(
            "/products",
            headers={
                "Origin": "http://localhost:3000",
                "Access-Control-Request-Method": "GET",
            },
        )
        assert preflight.status_code == 200
        assert preflight.headers["access-control-allow-origin"] == "http://localhost:3000"

        unauthorized = client.get(
            "/products",
            headers={"Origin": "http://localhost:3000"},
        )
        assert unauthorized.status_code == 401
        assert unauthorized.headers["access-control-allow-origin"] == "http://localhost:3000"

        first = client.post("/auth/register", json={
            "business_name": "First Test Business",
            "business_slug": "first-test-business",
            "email": "owner1@example.com",
            "password": "first-business-secure-password",
        })
        assert first.status_code == 201, first.text
        first_token = first.json()["access_token"]
        first_headers = {"Authorization": f"Bearer {first_token}"}

        initial_refresh = first.json()["refresh_token"]
        rotated = client.post("/auth/refresh", json={"refresh_token": initial_refresh})
        assert rotated.status_code == 200, rotated.text
        rotated_refresh = rotated.json()["refresh_token"]

        replay = client.post("/auth/refresh", json={"refresh_token": initial_refresh})
        assert replay.status_code == 401
        revoked = client.post("/auth/refresh", json={"refresh_token": rotated_refresh})
        assert revoked.status_code == 401

        # Guard the login query optimisation against future regressions.
        from sqlalchemy import event

        login_selects = []

        def record_login_select(_conn, _cursor, statement, _parameters, _context, _executemany):
            if statement.lstrip().upper().startswith("SELECT"):
                login_selects.append(statement)

        event.listen(engine, "before_cursor_execute", record_login_select)
        try:
            login = client.post("/auth/login", json={
                "email": "owner1@example.com",
                "password": "first-business-secure-password",
                "business_slug": "first-test-business",
            })
        finally:
            event.remove(engine, "before_cursor_execute", record_login_select)

        assert login.status_code == 200, login.text
        assert len(login_selects) == 1, f"Expected one login identity SELECT, observed {len(login_selects)}"

        # Logging out one device/session must not let replay of that revoked
        # token revoke a different, still-active session.
        second_device_login = client.post("/auth/login", json={
            "email": "owner1@example.com",
            "password": "first-business-secure-password",
            "business_slug": "first-test-business",
        })
        assert second_device_login.status_code == 200, second_device_login.text
        logged_out = client.post(
            "/auth/logout",
            json={"refresh_token": login.json()["refresh_token"]},
            headers={"Authorization": f"Bearer {login.json()['access_token']}"},
        )
        assert logged_out.status_code == 200, logged_out.text
        revoked_logout_token = client.post(
            "/auth/refresh",
            json={"refresh_token": login.json()["refresh_token"]},
        )
        assert revoked_logout_token.status_code == 401
        surviving_session = client.post(
            "/auth/refresh",
            json={"refresh_token": second_device_login.json()["refresh_token"]},
        )
        assert surviving_session.status_code == 200, surviving_session.text

        staff_member = client.post("/auth/members", json={
            "email": "staff1@example.com",
            "password": "staff-member-secure-password",
            "role": "staff",
        }, headers=first_headers)
        assert staff_member.status_code == 201, staff_member.text

        staff_login = client.post("/auth/login", json={
            "email": "staff1@example.com",
            "password": "staff-member-secure-password",
            "business_slug": "first-test-business",
        })
        assert staff_login.status_code == 200, staff_login.text
        staff_headers = {"Authorization": f"Bearer {staff_login.json()['access_token']}"}
        staff_write = client.post(
            "/categories",
            json={"name": "Forbidden Staff Category"},
            headers=staff_headers,
        )
        assert staff_write.status_code == 403

        owner_members = client.get("/auth/members", headers=first_headers)
        assert owner_members.status_code == 200
        staff_membership = next(
            row for row in owner_members.json()
            if row["email"] == "staff1@example.com"
        )

        created = client.post(
            "/categories",
            json={"name": "General"},
            headers=first_headers,
        )
        assert created.status_code in (200, 201), created.text
        category_id = created.json()["id"]

        product = client.post(
            "/products",
            json={"name": "First Tenant Product", "quantity": 4, "price": 25.0, "category_id": category_id},
            headers=first_headers,
        )
        assert product.status_code == 201, product.text
        product_id = product.json()["id"]

        first_list = client.get("/products", headers=first_headers)
        assert first_list.status_code == 200
        assert any(row["id"] == product_id for row in first_list.json())
        product_page = client.get("/products?skip=0&limit=1", headers=first_headers)
        assert product_page.status_code == 200
        assert len(product_page.json()) == 1
        category_products_page = client.get(
            f"/categories/{category_id}/products?skip=0&limit=1",
            headers=first_headers,
        )
        assert category_products_page.status_code == 200
        assert len(category_products_page.json()) == 1

        first_dashboard = client.get("/analytics/dashboard", headers=first_headers)
        assert first_dashboard.status_code == 200, first_dashboard.text
        assert first_dashboard.json()["inventory"]["product_count"] == 1
        assert first_dashboard.json()["inventory"]["inventory_valuation_at_current_sale_prices"] == 100.0
        assert first_dashboard.json()["inventory"]["low_stock_count"] == 1

        first_movements = client.get("/analytics/stock-movements", headers=first_headers)
        assert first_movements.status_code == 200
        assert first_movements.json()["count"] == 1
        assert first_movements.json()["movements"][0]["movement_type"] == "opening_stock"
        assert first_movements.json()["movements"][0]["quantity_change"] == 4

        assert client.get("/analytics/customers/performance", headers=first_headers).status_code == 200
        assert client.get("/analytics/categories/performance", headers=first_headers).status_code == 200
        depletion = client.get("/analytics/inventory/depletion-forecast", headers=first_headers)
        assert depletion.status_code == 200
        assert depletion.json()["status"] == "insufficient_data"

        customer = client.post("/customers", json={
            "full_name": "Payment Test Customer",
            "email": "payment-customer@example.com",
        }, headers=first_headers)
        assert customer.status_code == 201, customer.text
        order = client.post("/orders", json={"customer_id": customer.json()["id"]}, headers=first_headers)
        assert order.status_code == 201, order.text
        order_id = order.json()["id"]
        order_item = client.post(
            f"/orders/{order_id}/items",
            json={"product_id": product_id, "quantity": 2},
            headers=first_headers,
        )
        assert order_item.status_code == 201, order_item.text
        order_item_id = order_item.json()["id"]

        dashboard_with_unpaid_order = client.get("/analytics/dashboard", headers=first_headers)
        assert dashboard_with_unpaid_order.status_code == 200
        assert dashboard_with_unpaid_order.json()["orders"]["by_status"]["pending"] == 1
        assert dashboard_with_unpaid_order.json()["orders"]["outstanding_payment_orders"] == 1

        monkeypatch.setattr(maiin, "PAYSTACK_SECRET_KEY", "sk_test_unit_test_secret")
        def simulate_paystack_timeout(*args, **kwargs):
            raise httpx.TimeoutException("simulated network timeout")
        monkeypatch.setattr(httpx, "post", simulate_paystack_timeout)

        initialized = client.post(
            "/payments/initialize",
            json={"order_id": order_id},
            headers=first_headers,
        )
        assert initialized.status_code == 504, initialized.text
        payment_reference = initialized.json()["detail"]["reference"]

        pending_payments = client.get("/payments", headers=first_headers)
        assert any(item["reference"] == payment_reference and item["status"] == "pending"
                   for item in pending_payments.json())

        blocked_item_update = client.patch(
            f"/orders/{order_id}/items/{order_item_id}",
            json={"quantity": 1},
            headers=first_headers,
        )
        assert blocked_item_update.status_code == 409
        blocked_cancel = client.patch(
            f"/orders/{order_id}/status",
            json={"status": "cancelled"},
            headers=first_headers,
        )
        assert blocked_cancel.status_code == 409

        original_rollback = maiin.Session.rollback
        rollback_state = {"called": False}

        def tracked_rollback(session):
            rollback_state["called"] = True
            return original_rollback(session)

        monkeypatch.setattr(maiin.Session, "rollback", tracked_rollback)

        webhook_secret = "whsec_test_webhook_secret"
        monkeypatch.setattr(maiin, "PAYSTACK_WEBHOOK_SECRET", webhook_secret)

        def simulate_paystack_verify(*args, **kwargs):
            # Provider I/O must happen only after the route releases its
            # initial SQLAlchemy transaction/locks.
            assert rollback_state["called"], "DB transaction was held during Paystack verification"

            # Simulate the webhook winning the race while the verification
            # request is waiting on Paystack. The verifier must re-lock and
            # observe the already-successful transaction rather than apply
            # a stale state transition.
            race_payload = json.dumps({
                "event": "charge.success",
                "data": {
                    "reference": payment_reference,
                    "status": "success",
                    "amount": 5000,
                    "currency": "NGN",
                },
            }, separators=(",", ":")).encode()
            race_timestamp = str(int(time.time()))
            race_signature = hmac.new(
                webhook_secret.encode(),
                race_timestamp.encode() + b"." + race_payload,
                hashlib.sha512,
            ).hexdigest()
            race_webhook = client.post(
                "/payments/webhook",
                content=race_payload,
                headers={
                    "Paystack-Signature": f"t={race_timestamp},v1=whk_test:{race_signature}",
                    "Content-Type": "application/json",
                },
            )
            assert race_webhook.status_code == 200, race_webhook.text

            return httpx.Response(
                200,
                request=httpx.Request(
                    "GET",
                    f"https://api.paystack.co/transaction/verify/{payment_reference}",
                ),
                json={
                    "status": True,
                    "data": {
                        "reference": payment_reference,
                        "status": "success",
                        "amount": 5000,
                        "currency": "NGN",
                    },
                },
            )
        monkeypatch.setattr(httpx, "get", simulate_paystack_verify)
        # Ignore rollbacks from earlier requests; only the verification
        # request is relevant to this assertion.
        rollback_state["called"] = False

        verified = client.post(
            f"/payments/reference/{payment_reference}/verify",
            headers=first_headers,
        )
        assert verified.status_code == 200, verified.text
        assert verified.json()["status"] == "success"

        webhook_payload = json.dumps({
            "event": "charge.success",
            "data": {
                "reference": payment_reference,
                "status": "success",
                "amount": 5000,
                "currency": "NGN",
            },
        }, separators=(",", ":")).encode()
        webhook_timestamp = str(int(time.time()))
        webhook_signature = hmac.new(
            webhook_secret.encode(),
            webhook_timestamp.encode() + b"." + webhook_payload,
            hashlib.sha512,
        ).hexdigest()
        webhook_header = f"t={webhook_timestamp},v1=whk_test:{webhook_signature}"
        webhook_response = client.post(
            "/payments/webhook",
            content=webhook_payload,
            headers={
                "Paystack-Signature": webhook_header,
                "Content-Type": "application/json",
            },
        )
        assert webhook_response.status_code == 200, webhook_response.text

        order_detail = client.get(f"/orders/{order_id}", headers=first_headers)
        assert order_detail.status_code == 200
        assert order_detail.json()["payment_status"] == "paid"
        assert len(order_detail.json()["items"]) == 1
        assert order_detail.json()["items"][0]["product_name"] == "First Tenant Product"

        orders_page = client.get("/orders?skip=0&limit=1", headers=first_headers)
        assert orders_page.status_code == 200
        assert len(orders_page.json()) == 1
        customer_orders_page = client.get(
            f"/customers/{customer.json()['id']}/orders?skip=0&limit=1",
            headers=first_headers,
        )
        assert customer_orders_page.status_code == 200
        assert len(customer_orders_page.json()) == 1
        assert customer_orders_page.json()[0]["payment_status"] == "paid"
        assert len(customer_orders_page.json()[0]["items"]) == 1

        low_stock_page = client.get(
            "/reports/low-stock?threshold=5&skip=0&limit=1",
            headers=first_headers,
        )
        assert low_stock_page.status_code == 200
        assert low_stock_page.json()["low_stock_count"] == 1
        assert len(low_stock_page.json()["products"]) == 1

        movement_page = client.get(
            "/analytics/stock-movements?skip=0&limit=1",
            headers=first_headers,
        )
        assert movement_page.status_code == 200
        assert movement_page.json()["count"] == 1
        assert movement_page.json()["skip"] == 0
        assert movement_page.json()["limit"] == 1

        processed = client.patch(
            f"/orders/{order_id}/status",
            json={"status": "processing"},
            headers=first_headers,
        )
        assert processed.status_code == 200, processed.text

        deactivated = client.delete(
            f"/auth/members/{staff_membership['membership_id']}",
            headers=first_headers,
        )
        assert deactivated.status_code == 200
        assert client.get("/products", headers=staff_headers).status_code == 401
        assert client.post(
            "/auth/refresh",
            json={"refresh_token": staff_login.json()["refresh_token"]},
        ).status_code == 401

        second = client.post("/auth/register", json={
            "business_name": "Second Test Business",
            "business_slug": "second-test-business",
            "email": "owner2@example.com",
            "password": "second-business-secure-password",
        })
        assert second.status_code == 201, second.text
        second_headers = {"Authorization": f"Bearer {second.json()['access_token']}"}

        second_list = client.get("/products", headers=second_headers)
        assert second_list.status_code == 200
        assert second_list.json() == []

        second_dashboard = client.get("/analytics/dashboard", headers=second_headers)
        assert second_dashboard.status_code == 200, second_dashboard.text
        assert second_dashboard.json()["inventory"]["product_count"] == 0
        second_movements = client.get("/analytics/stock-movements", headers=second_headers)
        assert second_movements.status_code == 200
        assert second_movements.json()["count"] == 0

        hidden = client.get(f"/products/{product_id}", headers=second_headers)
        assert hidden.status_code == 404

    models.Base.metadata.drop_all(bind=engine)

def test_authentication_database_lookup_runs_in_worker_thread(monkeypatch):
    import threading

    models.Base.metadata.drop_all(bind=engine)
    models.Base.metadata.create_all(bind=engine)
    original_run_in_threadpool = maiin.run_in_threadpool
    observed = {}

    async def tracked_run_in_threadpool(func, *args, **kwargs):
        event_loop_thread_id = threading.get_ident()

        def record_worker_thread(*worker_args, **worker_kwargs):
            observed["event_loop_thread_id"] = event_loop_thread_id
            observed["database_worker_thread_id"] = threading.get_ident()
            return func(*worker_args, **worker_kwargs)

        return await original_run_in_threadpool(
            record_worker_thread, *args, **kwargs
        )

    monkeypatch.setattr(maiin, "run_in_threadpool", tracked_run_in_threadpool)

    try:
        with TestClient(maiin.app) as client:
            registered = client.post("/auth/register", json={
                "business_name": "Thread Isolation Business",
                "business_slug": "thread-isolation-business",
                "email": "thread-owner@example.com",
                "password": "thread-isolation-secure-password",
            })
            assert registered.status_code == 201, registered.text

            response = client.get(
                "/products",
                headers={
                    "Authorization": f"Bearer {registered.json()['access_token']}"
                },
            )
            assert response.status_code == 200, response.text

        assert observed["database_worker_thread_id"] != observed["event_loop_thread_id"]
    finally:
        models.Base.metadata.drop_all(bind=engine)

