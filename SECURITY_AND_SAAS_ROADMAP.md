# Secure SaaS Upgrade — Implementation Status

This branch is an incremental upgrade. It is not yet safe to expose as a multi-business SaaS API.

## Changes made in this branch

- Corrected FastAPI application construction (FastAPI()).
- Fixed order-item quantity updates so the requested quantity is persisted and stock is adjusted in the same database transaction.
- Added row-level locking around the order and order item during quantity changes and status transitions.
- Made cancellation restore reserved stock only on the valid transition into the cancelled state.
- Require an order to be paid before moving it into processing.
- Disabled client-controlled payment-status changes and client-created payment transactions. Paystack initialization and verified webhook processing remain the payment authority.
- Added a dependency manifest and GitHub Actions syntax/dependency validation.

## Critical release blocker: tenant isolation

The existing API was originally built for a single business. Its current database models do not have tenant ownership columns, and existing endpoints query records by primary key without tenant scope. Adding JWT authentication alone would not provide tenant isolation.

**Do not deploy this branch as a multi-tenant SaaS service until every data access path is tenant-scoped and the migration has been applied and verified.**

## Required implementation sequence

1. **Database migration:** introduce businesses/tenants, users, memberships, refresh-token sessions, and tenant ownership columns for products, categories, suppliers, customers, orders, order items, and payment transactions. Backfill all existing rows into the explicitly designated initial business. Add foreign keys, uniqueness constraints scoped to tenant, and indexes. Use Alembic; do not use create_all() as a production migration strategy.
2. **Authentication and authorization:** password hashing, short-lived JWT access tokens, refresh-token rotation with hashed token storage and reuse detection, logout/revocation, and role checks for owner/admin/manager/staff. Never trust a tenant ID supplied by a request body or URL as the authorization source.
3. **Tenant isolation:** derive the active tenant from the authenticated membership and apply it to every read, write, aggregate, join, background task, cache key, and payment callback. Add cross-tenant denial tests for every resource family. Consider PostgreSQL row-level security as defense in depth.
4. **Order and inventory invariants:** lock order and product rows in a consistent order; ensure stock reservation, quantity changes, cancellation, and payment transitions are atomic and idempotent. Add concurrent transaction tests against PostgreSQL.
5. **Payment security:** preserve raw-body webhook signature verification and provider-side transaction verification. Persist idempotency keys and prevent duplicate order charges. Subscription billing must remain separately modelled and disabled by default with BUSINESS_BILLING_ENABLED=false; it must never be confused with customer order payments.
6. **Analytics:** aggregate only within the active tenant. Label forecasts with data coverage and uncertainty; never invent predictions when history is insufficient.
7. **Operations:** add Docker, migrations in deployment, health/readiness checks, structured logs, rate limits, timeouts, metrics, backups, and CI tests. Cache only derived read models; never use cache as the source of truth for stock or payment state.

## Environment variables

Keep credentials out of source control. At minimum configure DATABASE_URL, PAYSTACK_SECRET_KEY, and PAYSTACK_WEBHOOK_SECRET in the deployment secret store. The business subscription feature flag must default to disabled.

## Validation status

GitHub Actions will run syntax compilation and dependency installation for this branch. A green CI run does not replace PostgreSQL integration tests, migration rehearsal, tenant-isolation tests, Paystack sandbox tests, or deployment verification.
