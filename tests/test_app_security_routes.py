import os

os.environ.setdefault("DATABASE_URL", "sqlite://")
os.environ.setdefault("JWT_SECRET_KEY", "test-secret-that-is-at-least-32-characters-long")

import maiin


def test_authentication_routes_are_registered():
    route_paths = {route.path for route in maiin.app.routes}
    assert "/auth/register" in route_paths
    assert "/auth/login" in route_paths
    assert "/auth/refresh" in route_paths
    assert "/auth/logout" in route_paths
    assert "/auth/claim-legacy" in route_paths


def test_webhook_remains_registered_as_public_provider_callback():
    route_paths = {route.path for route in maiin.app.routes}
    assert "/payments/webhook" in route_paths
