"""Remove the deferred email-based password recovery token store.

Revision ID: 20270102_0009
Revises: 20270102_0008
"""
from alembic import op
import sqlalchemy as sa

revision = "20270102_0009"
down_revision = "20270102_0008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("DROP TABLE IF EXISTS password_reset_tokens")


def downgrade() -> None:
    # Restore the exact prior schema so a full Alembic rollback can continue
    # through 0008 cleanly. This does not re-enable the recovery endpoints.
    op.create_table(
        "password_reset_tokens",
        sa.Column("id", sa.BigInteger(), primary_key=True),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("consumed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("token_hash", name="uq_password_reset_tokens_hash"),
    )
    op.create_index("ix_password_reset_tokens_user_created", "password_reset_tokens", ["user_id", "created_at"])
    op.create_index("ix_password_reset_tokens_expiry", "password_reset_tokens", ["expires_at"])
    op.execute("""
        DO $grant$
        BEGIN
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inventory_app') THEN
                GRANT SELECT, INSERT, UPDATE, DELETE ON password_reset_tokens TO inventory_app;
            END IF;
        END;
        $grant$
    """)
