"""Verify tenant migrations, isolation, and rollback against PostgreSQL CI."""
import os
from concurrent.futures import ThreadPoolExecutor
import sys
from pathlib import Path

# Running this file as `python tests/verify_postgres_migration.py` puts the
# tests directory, not the repository root, on sys.path. Add the project root
# so imports of database, models and tenant_context resolve consistently.
PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError

from database import SessionLocal
import models
from tenant_context import set_request_identity, reset_request_identity


class _RollbackSavepoint(Exception):
    pass


def main() -> None:
    url = os.environ["DATABASE_URL"]
    engine = create_engine(url, pool_pre_ping=True)
    with engine.begin() as connection:
        tenant = connection.execute(
            text("SELECT id, slug FROM tenants WHERE slug = 'legacy-business'")
        ).one()
        tenant_id = tenant.id
        assert tenant_id > 0
        connection.execute(
            text("SELECT set_config('app.current_tenant_id', :tenant_id, true)"),
            {"tenant_id": str(tenant_id)},
        )

        # The public webhook can resolve only a signed payment reference
        # before setting RLS context; the function returns no payment details.
        payment_reference = connection.execute(
            text(
                "SELECT reference FROM payment_transactions "
                "WHERE tenant_id = :tenant_id ORDER BY id LIMIT 1"
            ),
            {"tenant_id": tenant_id},
        ).scalar_one()
        connection.execute(
            text("SELECT set_config('app.current_tenant_id', '', true)")
        )
        webhook_lookup = connection.execute(
            text(
                "SELECT payment_id, tenant_id "
                "FROM public.lookup_payment_webhook_reference(:reference)"
            ),
            {"reference": payment_reference},
        ).one()
        assert webhook_lookup.tenant_id == tenant_id
        connection.execute(
            text("SELECT set_config('app.current_tenant_id', :tenant_id, true)"),
            {"tenant_id": str(tenant_id)},
        )
        assert connection.execute(
            text(
                "SELECT COUNT(*) FROM payment_transactions "
                "WHERE id = :payment_id AND tenant_id = :tenant_id"
            ),
            {"payment_id": webhook_lookup.payment_id, "tenant_id": tenant_id},
        ).scalar_one() == 1

        image_rls = connection.execute(
            text("""
                SELECT relrowsecurity, relforcerowsecurity
                FROM pg_class WHERE oid = 'public.product_images'::regclass
            """)
        ).one()
        assert image_rls.relrowsecurity and image_rls.relforcerowsecurity, (
            "Product image metadata must have enabled and forced row-level security"
        )
        image_policy = connection.execute(
            text("""
                SELECT COUNT(*) FROM pg_policies
                WHERE schemaname = 'public' AND tablename = 'product_images'
                  AND policyname = 'product_images_tenant_isolation'
            """)
        ).scalar_one()
        assert image_policy == 1, "Product image tenant isolation policy is missing"

        for table in (
            "products", "categories", "suppliers", "customers",
            "orders", "order_items", "payment_transactions",
        ):
            count = connection.execute(
                text(f"SELECT COUNT(*) FROM {table} WHERE tenant_id = :tenant_id"),
                {"tenant_id": tenant_id},
            ).scalar_one()
            assert count > 0, f"Legacy rows were not assigned to {table}"

        opening = connection.execute(
            text(
                "SELECT quantity_change FROM stock_movements "
                "WHERE product_id = 1 AND movement_type = 'migration_opening_balance'"
            )
        ).scalar_one()
        assert opening == 12

        assert connection.execute(
            text("SELECT COUNT(*) FROM business_subscriptions")
        ).scalar_one() == 0
        assert connection.execute(
            text("SELECT COUNT(*) FROM business_subscription_payments")
        ).scalar_one() == 0

        next_tenant_id = connection.execute(
            text(
                "INSERT INTO tenants (name, slug, is_active) "
                "VALUES ('Sequence Check', 'sequence-check', TRUE) RETURNING id"
            )
        ).scalar_one()
        assert next_tenant_id != tenant_id, "Tenant identity sequence was not advanced"

        # Switch the transaction-local RLS context before creating rows for
        # the second tenant. This also proves the test connection cannot see
        # another tenant's business rows merely because it is the schema owner.
        connection.execute(
            text("SELECT set_config('app.current_tenant_id', :tenant_id, true)"),
            {"tenant_id": str(next_tenant_id)},
        )
        # Same category/customer/supplier identifiers are allowed in a different
        # tenant. Use savepoints so the rollback rehearsal retains legacy data.
        for statement, params in (
            (
                "INSERT INTO categories (name, tenant_id) VALUES ('Legacy General', :tenant_id)",
                {"tenant_id": next_tenant_id},
            ),
            (
                "INSERT INTO suppliers (name, email, phone, tenant_id) VALUES "
                "('Second Supplier', 'supplier@example.test', '08000000002', :tenant_id)",
                {"tenant_id": next_tenant_id},
            ),
            (
                "INSERT INTO customers (full_name, email, tenant_id) VALUES "
                "('Second Customer', 'customer@example.test', :tenant_id)",
                {"tenant_id": next_tenant_id},
            ),
        ):
            try:
                with connection.begin_nested():
                    connection.execute(text(statement), params)
                    raise _RollbackSavepoint()
            except _RollbackSavepoint:
                pass
            except IntegrityError as exc:
                raise AssertionError(
                    "A tenant-scoped unique value was incorrectly blocked across tenants"
                ) from exc

        # A product must not reference a category owned by another tenant,
        # even when the category ID itself is valid. The product row is written
        # under tenant A's RLS context; its composite FK must reject tenant B's
        # category independently of the RLS row visibility rules.
        foreign_category_id = connection.execute(
            text("INSERT INTO categories (name, tenant_id) VALUES ('Foreign Category Probe', :tenant_id) RETURNING id"),
            {"tenant_id": next_tenant_id},
        ).scalar_one()
        connection.execute(
            text("SELECT set_config('app.current_tenant_id', :tenant_id, true)"),
            {"tenant_id": str(tenant_id)},
        )
        cross_tenant_product_rejected = False
        try:
            with connection.begin_nested():
                connection.execute(
                    text(
                        "INSERT INTO products (name, quantity, price, category_id, tenant_id) "
                        "VALUES ('Cross Tenant Probe', 1, 1.00, :category_id, :tenant_id)"
                    ),
                    {"category_id": foreign_category_id, "tenant_id": tenant_id},
                )
        except IntegrityError:
            cross_tenant_product_rejected = True
        assert cross_tenant_product_rejected, (
            "The database accepted a product-to-category reference across tenants"
        )

        # The unique order-line constraint must reject a duplicate product line.
        duplicate_rejected = False
        try:
            with connection.begin_nested():
                connection.execute(
                    text(
                        "INSERT INTO order_items (order_id, product_id, quantity, unit_price, tenant_id) "
                        "VALUES (1, 1, 1, 2500.00, :tenant_id)"
                    ),
                    {"tenant_id": tenant_id},
                )
        except IntegrityError:
            duplicate_rejected = True
        assert duplicate_rejected, "Duplicate order product line was not rejected"

    # PostgreSQL superusers bypass RLS even with FORCE ROW LEVEL SECURITY.
    # Verify fail-closed behaviour using a separate non-owner, non-superuser role.
    with engine.begin() as connection:
        connection.execute(text("DROP ROLE IF EXISTS rls_verification_reader"))
        connection.execute(text("CREATE ROLE rls_verification_reader NOLOGIN"))
        connection.execute(text("GRANT USAGE ON SCHEMA public TO rls_verification_reader"))
        connection.execute(text("GRANT SELECT ON products TO rls_verification_reader"))
        connection.execute(text("SET LOCAL ROLE rls_verification_reader"))
        connection.execute(
            text("SELECT set_config('app.current_tenant_id', '', true)")
        )
        visible_rows_without_context = connection.execute(
            text("SELECT COUNT(*) FROM products")
        ).scalar_one()
        assert visible_rows_without_context == 0, (
            "RLS exposed product rows without a tenant context to a restricted role"
        )
        connection.execute(text("RESET ROLE"))
        connection.execute(text("REVOKE SELECT ON products FROM rls_verification_reader"))
        connection.execute(text("REVOKE USAGE ON SCHEMA public FROM rls_verification_reader"))
        connection.execute(text("DROP ROLE rls_verification_reader"))

    # Exercise the same conditional SQL stock reservation used by the API.
    with engine.begin() as connection:
        connection.execute(
            text("SELECT set_config('app.current_tenant_id', :tenant_id, true)"),
            {"tenant_id": str(tenant_id)},
        )
        connection.execute(
            text("UPDATE products SET quantity = 1 WHERE id = 1 AND tenant_id = :tenant_id"),
            {"tenant_id": tenant_id},
        )

    def reserve_one_unit() -> int:
        with engine.begin() as connection:
            connection.execute(
                text("SELECT set_config('app.current_tenant_id', :tenant_id, true)"),
                {"tenant_id": str(tenant_id)},
            )
            result = connection.execute(
                text(
                    "UPDATE products SET quantity = quantity - 1 "
                    "WHERE id = 1 AND tenant_id = :tenant_id AND quantity >= 1"
                ),
                {"tenant_id": tenant_id},
            )
            return result.rowcount

    with ThreadPoolExecutor(max_workers=2) as executor:
        reservation_results = list(executor.map(lambda _: reserve_one_unit(), range(2)))
    assert sum(reservation_results) == 1, "Concurrent reservations oversold available stock"

    with engine.begin() as connection:
        connection.execute(
            text("SELECT set_config('app.current_tenant_id', :tenant_id, true)"),
            {"tenant_id": str(tenant_id)},
        )
        remaining = connection.execute(
            text("SELECT quantity FROM products WHERE id = 1 AND tenant_id = :tenant_id"),
            {"tenant_id": tenant_id},
        ).scalar_one()
        assert remaining == 0
        connection.execute(
            text("UPDATE products SET quantity = 12 WHERE id = 1 AND tenant_id = :tenant_id"),
            {"tenant_id": tenant_id},
        )

    db = SessionLocal()
    tokens = set_request_identity(tenant_id=next_tenant_id, user_id=999, role="owner")
    try:
        hidden = db.query(models.ProductModel).filter(models.ProductModel.id == 1).first()
        assert hidden is None, "A different tenant can read the legacy product"
    finally:
        reset_request_identity(tokens)
        db.close()

    engine.dispose()
    print("PostgreSQL tenant migration and legacy data backfill verified.")


if __name__ == "__main__":
    main()
