"""Enable PostgreSQL row-level security for tenant-owned business tables.

Revision ID: 20261231_0003
Revises: 20261231_0002
"""
from alembic import op

revision = "20261231_0003"
down_revision = "20261231_0002"
branch_labels = None
depends_on = None

TENANT_TABLES = (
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


def upgrade() -> None:
    for table in TENANT_TABLES:
        op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
        op.execute(
            f"""
            CREATE POLICY tenant_isolation_{table}
            ON {table}
            USING (
                tenant_id = NULLIF(
                    current_setting('app.current_tenant_id', true), ''
                )::bigint
            )
            WITH CHECK (
                tenant_id = NULLIF(
                    current_setting('app.current_tenant_id', true), ''
                )::bigint
            )
            """
        )


def downgrade() -> None:
    for table in reversed(TENANT_TABLES):
        op.execute(f"DROP POLICY IF EXISTS tenant_isolation_{table} ON {table}")
        op.execute(f"ALTER TABLE {table} NO FORCE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {table} DISABLE ROW LEVEL SECURITY")
