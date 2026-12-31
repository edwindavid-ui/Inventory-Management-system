import os

# Model metadata can be inspected without opening a database connection.
os.environ.setdefault("DATABASE_URL", "sqlite://")

import models


def test_all_business_tables_have_required_tenant_ownership():
    business_tables = (
        "products",
        "categories",
        "suppliers",
        "customers",
        "orders",
        "order_items",
        "payment_transactions",
        "business_subscriptions",
        "business_subscription_payments",
        "stock_movements",
    )
    for table_name in business_tables:
        table = models.Base.metadata.tables[table_name]
        assert "tenant_id" in table.c
        assert table.c.tenant_id.nullable is False
        assert any(
            fk.target_fullname == "tenants.id"
            for fk in table.c.tenant_id.foreign_keys
        )


def test_authentication_schema_has_membership_and_refresh_session_boundaries():
    assert "tenants" in models.Base.metadata.tables
    assert "users" in models.Base.metadata.tables
    assert "memberships" in models.Base.metadata.tables
    assert "refresh_token_sessions" in models.Base.metadata.tables

    membership = models.Base.metadata.tables["memberships"]
    assert {"user_id", "tenant_id", "role", "is_active"} <= set(membership.c.keys())

    refresh_sessions = models.Base.metadata.tables["refresh_token_sessions"]
    assert {
        "user_id", "tenant_id", "token_hash", "expires_at", "revoked_at",
        "replaced_by_hash",
    } <= set(refresh_sessions.c.keys())


def test_subscription_billing_is_separate_from_order_payment_records():
    assert "business_subscriptions" in models.Base.metadata.tables
    assert "business_subscription_payments" in models.Base.metadata.tables
    assert models.Base.metadata.tables["business_subscription_payments"].c.subscription_id is not None


def test_stock_movement_records_capture_signed_quantity_changes():
    movement = models.Base.metadata.tables["stock_movements"]
    assert {"tenant_id", "product_id", "product_name", "movement_type", "quantity_change", "created_at"} <= set(movement.c.keys())



def test_order_items_have_tenant_scoped_duplicate_protection():
    table = models.Base.metadata.tables["order_items"]
    unique_names = {
        constraint.name
        for constraint in table.constraints
        if constraint.__class__.__name__ == "UniqueConstraint"
    }
    assert "uq_order_items_tenant_order_product" in unique_names
