"""Add composite indexes for high-volume tenant analytics lookups.

Revision ID: 20261231_0005
Revises: 20261231_0004
"""
from alembic import op

revision = "20261231_0005"
down_revision = "20261231_0004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index(
        "ix_payment_transactions_tenant_status_created",
        "payment_transactions",
        ["tenant_id", "status", "created_at"],
    )
    op.create_index(
        "ix_payment_transactions_tenant_order",
        "payment_transactions",
        ["tenant_id", "order_id"],
    )
    op.create_index(
        "ix_stock_movements_tenant_created",
        "stock_movements",
        ["tenant_id", "created_at"],
    )
    op.create_index(
        "ix_stock_movements_tenant_type_reference_created",
        "stock_movements",
        ["tenant_id", "movement_type", "reference_type", "created_at"],
    )


def downgrade() -> None:
    op.drop_index(
        "ix_stock_movements_tenant_type_reference_created",
        table_name="stock_movements",
    )
    op.drop_index(
        "ix_stock_movements_tenant_created",
        table_name="stock_movements",
    )
    op.drop_index(
        "ix_payment_transactions_tenant_order",
        table_name="payment_transactions",
    )
    op.drop_index(
        "ix_payment_transactions_tenant_status_created",
        table_name="payment_transactions",
    )
