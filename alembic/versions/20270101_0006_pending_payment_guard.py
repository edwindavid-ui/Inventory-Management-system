"""Enforce one pending payment attempt per order under concurrency.

Revision ID: 20270101_0006
Revises: 20261231_0005
"""
from alembic import op
import sqlalchemy as sa

revision = "20270101_0006"
down_revision = "20261231_0005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    duplicates = op.get_bind().execute(
        sa.text(
            "SELECT tenant_id, order_id FROM payment_transactions "
            "WHERE status = 'pending' "
            "GROUP BY tenant_id, order_id HAVING COUNT(*) > 1 LIMIT 1"
        )
    ).first()
    if duplicates:
        raise RuntimeError(
            "Multiple pending payments exist for one order; reconcile them before applying the payment concurrency constraint"
        )
    op.create_index(
        "uq_payment_transactions_one_pending_per_order",
        "payment_transactions",
        ["tenant_id", "order_id"],
        unique=True,
        postgresql_where=sa.text("status = 'pending'"),
    )


def downgrade() -> None:
    op.drop_index(
        "uq_payment_transactions_one_pending_per_order",
        table_name="payment_transactions",
    )
