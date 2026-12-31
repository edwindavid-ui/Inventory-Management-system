"""Add a narrowly scoped lookup for signed payment webhooks.

Revision ID: 20261231_0004
Revises: 20261231_0003
"""
from alembic import op

revision = "20261231_0004"
down_revision = "20261231_0003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # The function is SECURITY DEFINER so the public Paystack webhook can
    # resolve one high-entropy payment reference before tenant RLS context is
    # known. It reveals only the payment and tenant IDs; all subsequent reads
    # and writes remain subject to the normal tenant RLS policies.
    op.execute(
        """
        CREATE FUNCTION public.lookup_payment_webhook_reference(p_reference text)
        RETURNS TABLE (payment_id integer, tenant_id integer)
        LANGUAGE sql
        STABLE
        SECURITY DEFINER
        SET search_path = pg_catalog, public
        SET row_security = off
        AS $function$
            SELECT payment.id, payment.tenant_id
            FROM public.payment_transactions AS payment
            WHERE payment.reference = p_reference
            LIMIT 1
        $function$
        """
    )
    op.execute(
        "REVOKE ALL ON FUNCTION public.lookup_payment_webhook_reference(text) FROM PUBLIC"
    )
    op.execute(
        """
        DO $grant$
        BEGIN
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inventory_app') THEN
                GRANT EXECUTE ON FUNCTION public.lookup_payment_webhook_reference(text)
                TO inventory_app;
            END IF;
        END;
        $grant$
        """
    )


def downgrade() -> None:
    op.execute(
        "DROP FUNCTION IF EXISTS public.lookup_payment_webhook_reference(text)"
    )
