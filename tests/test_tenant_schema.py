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



def test_tenant_aware_composite_foreign_keys_are_declared_in_metadata():
    expected = {
        "products": {
            "fk_products_tenant_category": (("tenant_id", "category_id"), ("categories.tenant_id", "categories.id")),
            "fk_products_tenant_supplier": (("tenant_id", "supplier_id"), ("suppliers.tenant_id", "suppliers.id")),
        },
        "orders": {
            "fk_orders_tenant_customer": (("tenant_id", "customer_id"), ("customers.tenant_id", "customers.id")),
        },
        "order_items": {
            "fk_order_items_tenant_order": (("tenant_id", "order_id"), ("orders.tenant_id", "orders.id")),
            "fk_order_items_tenant_product": (("tenant_id", "product_id"), ("products.tenant_id", "products.id")),
        },
        "payment_transactions": {
            "fk_payment_transactions_tenant_order": (("tenant_id", "order_id"), ("orders.tenant_id", "orders.id")),
        },
        "stock_movements": {
            "fk_stock_movements_tenant_product": (("tenant_id", "product_id"), ("products.tenant_id", "products.id")),
        },
        "business_subscription_payments": {
            "fk_subscription_payments_tenant_subscription": (("tenant_id", "subscription_id"), ("business_subscriptions.tenant_id", "business_subscriptions.id")),
        },
    }
    for table_name, constraints in expected.items():
        table = models.Base.metadata.tables[table_name]
        actual = {constraint.name: constraint for constraint in table.foreign_key_constraints}
        for name, (local_columns, remote_columns) in constraints.items():
            constraint = actual[name]
            assert tuple(column.name for column in constraint.columns) == local_columns
            assert tuple(element.target_fullname for element in constraint.elements) == remote_columns


def test_tenant_analytics_indexes_cover_payment_and_stock_history_queries():
    payment = models.Base.metadata.tables["payment_transactions"]
    payment_indexes = {
        index.name: tuple(column.name for column in index.columns)
        for index in payment.indexes
    }
    assert payment_indexes["ix_payment_transactions_tenant_status_created"] == (
        "tenant_id", "status", "created_at"
    )
    assert payment_indexes["ix_payment_transactions_tenant_order"] == (
        "tenant_id", "order_id"
    )

    movements = models.Base.metadata.tables["stock_movements"]
    movement_indexes = {
        index.name: tuple(column.name for column in index.columns)
        for index in movements.indexes
    }
    assert movement_indexes["ix_stock_movements_tenant_type_reference_created"] == (
        "tenant_id", "movement_type", "reference_type", "created_at"
    )
    assert movement_indexes["ix_stock_movements_tenant_created"] == (
        "tenant_id", "created_at"
    )
