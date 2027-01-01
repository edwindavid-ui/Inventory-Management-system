"""Enforce tenant ownership across related business records.

Revision ID: 20261231_0002
Revises: 20261231_0001
"""
from alembic import op
import sqlalchemy as sa

revision = "20261231_0002"
down_revision = "20261231_0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # PostgreSQL requires a unique key matching each composite FK target.
    for table, name in (
        ("categories", "uq_categories_tenant_id_id"),
        ("suppliers", "uq_suppliers_tenant_id_id"),
        ("customers", "uq_customers_tenant_id_id"),
        ("products", "uq_products_tenant_id_id"),
        ("orders", "uq_orders_tenant_id_id"),
        ("business_subscriptions", "uq_business_subscriptions_tenant_id_id"),
    ):
        op.create_unique_constraint(name, table, ["tenant_id", "id"])

    # Remove the old single-column relationships before installing tenant-aware
    # composite relationships. The tenant_id -> tenants.id constraints remain.
    for table, name in (
        ("products", "products_category_id_fkey"),
        ("products", "products_supplier_id_fkey"),
        ("orders", "orders_customer_id_fkey"),
        ("order_items", "order_items_order_id_fkey"),
        ("order_items", "order_items_product_id_fkey"),
        ("payment_transactions", "payment_transactions_order_id_fkey"),
        ("stock_movements", "stock_movements_product_id_fkey"),
        ("business_subscription_payments", "business_subscription_payments_subscription_id_fkey"),
    ):
        op.drop_constraint(name, table, type_="foreignkey")

    op.create_foreign_key(
        "fk_products_tenant_category", "products", "categories",
        ["tenant_id", "category_id"], ["tenant_id", "id"], ondelete="RESTRICT",
    )
    op.create_foreign_key(
        "fk_products_tenant_supplier", "products", "suppliers",
        ["tenant_id", "supplier_id"], ["tenant_id", "id"], ondelete="RESTRICT",
    )
    op.create_foreign_key(
        "fk_orders_tenant_customer", "orders", "customers",
        ["tenant_id", "customer_id"], ["tenant_id", "id"], ondelete="RESTRICT",
    )
    op.create_foreign_key(
        "fk_order_items_tenant_order", "order_items", "orders",
        ["tenant_id", "order_id"], ["tenant_id", "id"], ondelete="CASCADE",
    )
    op.create_foreign_key(
        "fk_order_items_tenant_product", "order_items", "products",
        ["tenant_id", "product_id"], ["tenant_id", "id"], ondelete="RESTRICT",
    )
    op.create_foreign_key(
        "fk_payment_transactions_tenant_order", "payment_transactions", "orders",
        ["tenant_id", "order_id"], ["tenant_id", "id"], ondelete="RESTRICT",
    )
    op.create_foreign_key(
        "fk_stock_movements_tenant_product", "stock_movements", "products",
        ["tenant_id", "product_id"], ["tenant_id", "id"], ondelete="RESTRICT",
    )
    op.create_foreign_key(
        "fk_subscription_payments_tenant_subscription",
        "business_subscription_payments", "business_subscriptions",
        ["tenant_id", "subscription_id"], ["tenant_id", "id"], ondelete="RESTRICT",
    )


def downgrade() -> None:
    for table, name in (
        ("business_subscription_payments", "fk_subscription_payments_tenant_subscription"),
        ("stock_movements", "fk_stock_movements_tenant_product"),
        ("payment_transactions", "fk_payment_transactions_tenant_order"),
        ("order_items", "fk_order_items_tenant_product"),
        ("order_items", "fk_order_items_tenant_order"),
        ("orders", "fk_orders_tenant_customer"),
        ("products", "fk_products_tenant_supplier"),
        ("products", "fk_products_tenant_category"),
    ):
        op.drop_constraint(name, table, type_="foreignkey")

    op.create_foreign_key(
        "products_category_id_fkey", "products", "categories",
        ["category_id"], ["id"],
    )
    op.create_foreign_key(
        "products_supplier_id_fkey", "products", "suppliers",
        ["supplier_id"], ["id"],
    )
    op.create_foreign_key(
        "orders_customer_id_fkey", "orders", "customers",
        ["customer_id"], ["id"],
    )
    op.create_foreign_key(
        "order_items_order_id_fkey", "order_items", "orders",
        ["order_id"], ["id"],
    )
    op.create_foreign_key(
        "order_items_product_id_fkey", "order_items", "products",
        ["product_id"], ["id"],
    )
    op.create_foreign_key(
        "payment_transactions_order_id_fkey", "payment_transactions", "orders",
        ["order_id"], ["id"],
    )
    op.create_foreign_key(
        "stock_movements_product_id_fkey", "stock_movements", "products",
        ["product_id"], ["id"], ondelete="RESTRICT",
    )
    op.create_foreign_key(
        "business_subscription_payments_subscription_id_fkey",
        "business_subscription_payments", "business_subscriptions",
        ["subscription_id"], ["id"], ondelete="RESTRICT",
    )

    for table, name in (
        ("categories", "uq_categories_tenant_id_id"),
        ("suppliers", "uq_suppliers_tenant_id_id"),
        ("customers", "uq_customers_tenant_id_id"),
        ("products", "uq_products_tenant_id_id"),
        ("orders", "uq_orders_tenant_id_id"),
        ("business_subscriptions", "uq_business_subscriptions_tenant_id_id"),
    ):
        op.drop_constraint(name, table, type_="unique")
