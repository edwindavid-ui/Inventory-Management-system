"""Remove the deferred email-based password recovery token store.

Revision ID: 20270102_0009
Revises: 20270102_0008
"""
from alembic import op

revision = "20270102_0009"
down_revision = "20270102_0008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("DROP TABLE IF EXISTS password_reset_tokens")


def downgrade() -> None:
    # Recovery is intentionally deferred. Recreating this table would restore
    # storage without restoring a complete, supported recovery workflow.
    pass
