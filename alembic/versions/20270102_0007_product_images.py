"""Add tenant-isolated product image metadata for private B2 objects.

Revision ID: 20270102_0007
Revises: 20270101_0006
"""
from alembic import op
import sqlalchemy as sa

revision = "20270102_0007"
down_revision = "20270101_0006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "product_images",
        sa.Column("tenant_id", sa.Integer(), nullable=False),
        sa.Column("product_id", sa.Integer(), nullable=False),
        sa.Column("object_key", sa.Text(), nullable=False),
        sa.Column("content_type", sa.String(length=32), nullable=False),
        sa.Column("byte_size", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False, server_default="pending"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        sa.PrimaryKeyConstraint("tenant_id", "product_id", name="pk_product_images"),
        sa.UniqueConstraint("object_key", name="uq_product_images_object_key"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "product_id"],
            ["products.tenant_id", "products.id"],
            name="fk_product_images_product_tenant",
            ondelete="RESTRICT",
        ),
        sa.CheckConstraint("content_type IN ('image/jpeg', 'image/png', 'image/webp')", name="ck_product_images_content_type"),
        sa.CheckConstraint("byte_size > 0 AND byte_size <= 5242880", name="ck_product_images_byte_size"),
        sa.CheckConstraint("status IN ('pending', 'active')", name="ck_product_images_status"),
    )
    op.execute("ALTER TABLE product_images ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE product_images FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY product_images_tenant_isolation ON product_images
        USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::bigint)
        WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::bigint)
    """)
    op.create_index("ix_product_images_tenant_created", "product_images", ["tenant_id", "created_at"])
    op.execute("""
        DO $grant$
        BEGIN
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inventory_app') THEN
                GRANT SELECT, INSERT, UPDATE, DELETE ON product_images TO inventory_app;
            END IF;
        END;
        $grant$
    """)


def downgrade() -> None:
    op.drop_index("ix_product_images_tenant_created", table_name="product_images")
    op.drop_table("product_images")
