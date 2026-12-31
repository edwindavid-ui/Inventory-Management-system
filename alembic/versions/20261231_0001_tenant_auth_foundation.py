"""Create tenant/auth tables and backfill existing inventory records.

All pre-existing rows are assigned to the explicitly designated legacy tenant.
The migration does not create a login or password; the first owner account is
created through the application registration flow in a subsequent change.
"""
from alembic import op
import sqlalchemy as sa

revision = "20261231_0001"
down_revision = None
branch_labels = None
depends_on = None



def upgrade() -> None:
    op.create_table(
        "tenants",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("name", sa.String(length=160), nullable=False),
        sa.Column("slug", sa.String(length=180), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_tenants_id", "tenants", ["id"], unique=False)
    op.create_index("ix_tenants_slug", "tenants", ["slug"], unique=True)

    connection = op.get_bind()
    business_id = connection.execute(
        sa.text(
            "INSERT INTO tenants (name, slug, is_active) "
            "VALUES (:name, :slug, TRUE) RETURNING id"
        ),
        {"name": "Legacy Business", "slug": "legacy-business"},
    ).scalar_one()

    op.create_table(
        "users",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("email", sa.String(length=255), nullable=False),
        sa.Column("password_hash", sa.String(length=255), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("is_platform_admin", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_users_id", "users", ["id"], unique=False)
    op.create_index("ix_users_email", "users", ["email"], unique=True)

    op.create_table(
        "memberships",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("tenant_id", sa.Integer(), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("role", sa.String(length=20), nullable=False, server_default="staff"),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("user_id", "tenant_id", name="uq_membership_user_tenant"),
        sa.CheckConstraint("role IN ('owner', 'admin', 'manager', 'staff')", name="ck_membership_role"),
    )
    op.create_index("ix_memberships_id", "memberships", ["id"], unique=False)
    op.create_index("ix_memberships_tenant_user", "memberships", ["tenant_id", "user_id"])

    op.create_table(
        "refresh_token_sessions",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("tenant_id", sa.Integer(), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("replaced_by_hash", sa.String(length=64), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_refresh_token_sessions_id", "refresh_token_sessions", ["id"], unique=False)
    op.create_index("ix_refresh_token_sessions_token_hash", "refresh_token_sessions", ["token_hash"], unique=True)
    op.create_index("ix_refresh_sessions_user_tenant", "refresh_token_sessions", ["user_id", "tenant_id"])

    # Business subscription billing is deliberately separate from customer
    # order payments and remains inactive until explicitly enabled.
    op.create_table(
        "business_subscriptions",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("tenant_id", sa.Integer(), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("plan_code", sa.String(length=50), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False, server_default="inactive"),
        sa.Column("provider", sa.String(length=20), nullable=False, server_default="paystack"),
        sa.Column("provider_customer_code", sa.String(length=120), nullable=True),
        sa.Column("provider_subscription_code", sa.String(length=120), nullable=True),
        sa.Column("next_payment_date", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint(
            "status IN ('inactive', 'trialing', 'active', 'past_due', 'cancelled')",
            name="ck_business_subscription_status",
        ),
    )
    op.create_index("ix_business_subscriptions_id", "business_subscriptions", ["id"], unique=False)
    op.create_index("ix_business_subscriptions_tenant_id", "business_subscriptions", ["tenant_id"], unique=True)

    op.create_table(
        "business_subscription_payments",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("tenant_id", sa.Integer(), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("subscription_id", sa.Integer(), sa.ForeignKey("business_subscriptions.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("reference", sa.String(length=100), nullable=False),
        sa.Column("amount", sa.Numeric(12, 2), nullable=False),
        sa.Column("currency", sa.String(length=3), nullable=False, server_default="NGN"),
        sa.Column("status", sa.String(length=20), nullable=False, server_default="pending"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("paid_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "status IN ('pending', 'success', 'failed')",
            name="ck_business_subscription_payment_status",
        ),
    )
    op.create_index("ix_business_subscription_payments_id", "business_subscription_payments", ["id"], unique=False)
    op.create_index("ix_business_subscription_payments_tenant_id", "business_subscription_payments", ["tenant_id"], unique=False)
    op.create_index("ix_business_subscription_payments_reference", "business_subscription_payments", ["reference"], unique=True)
    op.create_index("ix_subscription_payments_tenant_created", "business_subscription_payments", ["tenant_id", "created_at"])

    op.create_table(
        "stock_movements",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("tenant_id", sa.Integer(), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("product_id", sa.Integer(), sa.ForeignKey("products.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("product_name", sa.String(), nullable=False),
        sa.Column("movement_type", sa.String(length=40), nullable=False),
        sa.Column("quantity_change", sa.Integer(), nullable=False),
        sa.Column("reference_type", sa.String(length=40), nullable=True),
        sa.Column("reference_id", sa.Integer(), nullable=True),
        sa.Column("note", sa.String(length=255), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("quantity_change <> 0", name="ck_stock_movement_nonzero"),
    )
    op.create_index("ix_stock_movements_id", "stock_movements", ["id"], unique=False)
    op.create_index("ix_stock_movements_tenant_id", "stock_movements", ["tenant_id"], unique=False)
    op.create_index("ix_stock_movements_product_id", "stock_movements", ["product_id"], unique=False)
    op.create_index("ix_stock_movements_tenant_product_created", "stock_movements", ["tenant_id", "product_id", "created_at"])

    for table in (
        "products", "categories", "suppliers", "customers",
        "orders", "order_items", "payment_transactions",
    ):
        op.add_column(table, sa.Column("tenant_id", sa.Integer(), nullable=True))
        op.execute(
            sa.text(f"UPDATE {table} SET tenant_id = :tenant_id WHERE tenant_id IS NULL")
            .bindparams(tenant_id=business_id)
        )
        op.alter_column(table, "tenant_id", existing_type=sa.Integer(), nullable=False)
        op.create_foreign_key(
            f"fk_{table}_tenant_id_tenants",
            table,
            "tenants",
            ["tenant_id"],
            ["id"],
            ondelete="RESTRICT",
        )
        op.create_index(f"ix_{table}_tenant_id", table, ["tenant_id"], unique=False)

    op.create_index("ix_products_tenant_category", "products", ["tenant_id", "category_id"])
    op.create_index("ix_products_tenant_supplier", "products", ["tenant_id", "supplier_id"])
    op.create_index("ix_orders_tenant_status", "orders", ["tenant_id", "status"])
    op.create_index("ix_orders_tenant_payment_status", "orders", ["tenant_id", "payment_status"])
    op.create_index("ix_order_items_tenant_order", "order_items", ["tenant_id", "order_id"])
    op.create_index("ix_order_items_tenant_product", "order_items", ["tenant_id", "product_id"])
    op.create_index("ix_payment_transactions_tenant_created", "payment_transactions", ["tenant_id", "created_at"])
    op.create_index("ix_payment_transactions_tenant_status", "payment_transactions", ["tenant_id", "status"])

    # Replace legacy global uniqueness with per-business uniqueness so two
    # separate businesses can use the same category or customer/supplier email.
    for table, column, constraint_name in (
        ("categories", "name", "uq_categories_tenant_name"),
        ("suppliers", "email", "uq_suppliers_tenant_email"),
        ("customers", "email", "uq_customers_tenant_email"),
    ):
        inspector = sa.inspect(op.get_bind())
        for constraint in inspector.get_unique_constraints(table):
            if constraint.get("column_names") == [column]:
                op.drop_constraint(constraint["name"], table, type_="unique")
        op.create_unique_constraint(
            constraint_name, table, ["tenant_id", column]
        )

    # Prevent concurrent duplicate order lines. Refuse to silently discard
    # any duplicate legacy rows if an older deployment already contains them.
    duplicates = op.get_bind().execute(
        sa.text(
            "SELECT order_id, product_id FROM order_items "
            "GROUP BY order_id, product_id HAVING COUNT(*) > 1 LIMIT 1"
        )
    ).first()
    if duplicates:
        raise RuntimeError(
            "Duplicate product lines exist in a legacy order; reconcile them before migrating"
        )
    op.create_unique_constraint(
        "uq_order_items_tenant_order_product",
        "order_items",
        ["tenant_id", "order_id", "product_id"],
    )

    # Preserve the pre-migration stock balances as opening ledger entries.
    op.execute(
        """
        INSERT INTO stock_movements (
            tenant_id, product_id, product_name, movement_type,
            quantity_change, reference_type, reference_id, note
        )
        SELECT
            tenant_id, id, name, 'migration_opening_balance',
            quantity, 'migration', id,
            'Opening balance captured during tenant migration'
        FROM products
        WHERE quantity <> 0
        """
    )


def downgrade() -> None:
    op.drop_constraint(
        "uq_order_items_tenant_order_product",
        "order_items",
        type_="unique",
    )
    op.drop_index("ix_stock_movements_tenant_product_created", table_name="stock_movements")
    op.drop_index("ix_stock_movements_product_id", table_name="stock_movements")
    op.drop_index("ix_stock_movements_tenant_id", table_name="stock_movements")
    op.drop_index("ix_stock_movements_id", table_name="stock_movements")
    op.drop_table("stock_movements")

    op.drop_index("ix_subscription_payments_tenant_created", table_name="business_subscription_payments")
    op.drop_index("ix_business_subscription_payments_reference", table_name="business_subscription_payments")
    op.drop_index("ix_business_subscription_payments_tenant_id", table_name="business_subscription_payments")
    op.drop_index("ix_business_subscription_payments_id", table_name="business_subscription_payments")
    op.drop_table("business_subscription_payments")

    op.drop_index("ix_business_subscriptions_tenant_id", table_name="business_subscriptions")
    op.drop_index("ix_business_subscriptions_id", table_name="business_subscriptions")
    op.drop_table("business_subscriptions")

    for table, constraint_name in (
        ("categories", "uq_categories_tenant_name"),
        ("suppliers", "uq_suppliers_tenant_email"),
        ("customers", "uq_customers_tenant_email"),
    ):
        op.drop_constraint(constraint_name, table, type_="unique")

    for index_name, table_name in (
        ("ix_products_tenant_category", "products"),
        ("ix_products_tenant_supplier", "products"),
        ("ix_orders_tenant_status", "orders"),
        ("ix_orders_tenant_payment_status", "orders"),
        ("ix_order_items_tenant_order", "order_items"),
        ("ix_order_items_tenant_product", "order_items"),
        ("ix_payment_transactions_tenant_created", "payment_transactions"),
        ("ix_payment_transactions_tenant_status", "payment_transactions"),
    ):
        op.drop_index(index_name, table_name=table_name)

    for table in (
        "products", "categories", "suppliers", "customers",
        "orders", "order_items", "payment_transactions",
    ):
        op.drop_index(f"ix_{table}_tenant_id", table_name=table)
        op.drop_constraint(f"fk_{table}_tenant_id_tenants", table, type_="foreignkey")
        op.drop_column(table, "tenant_id")

    # Restore the pre-SaaS global uniqueness rules on downgrade.
    op.create_unique_constraint("uq_categories_name_legacy", "categories", ["name"])
    op.create_unique_constraint("uq_suppliers_email_legacy", "suppliers", ["email"])
    op.create_unique_constraint("uq_customers_email_legacy", "customers", ["email"])

    op.drop_index("ix_refresh_sessions_user_tenant", table_name="refresh_token_sessions")
    op.drop_index("ix_refresh_token_sessions_token_hash", table_name="refresh_token_sessions")
    op.drop_index("ix_refresh_token_sessions_id", table_name="refresh_token_sessions")
    op.drop_table("refresh_token_sessions")

    op.drop_index("ix_memberships_tenant_user", table_name="memberships")
    op.drop_index("ix_memberships_id", table_name="memberships")
    op.drop_table("memberships")

    op.drop_index("ix_users_email", table_name="users")
    op.drop_index("ix_users_id", table_name="users")
    op.drop_table("users")

    op.drop_index("ix_tenants_slug", table_name="tenants")
    op.drop_index("ix_tenants_id", table_name="tenants")
    op.drop_table("tenants")
