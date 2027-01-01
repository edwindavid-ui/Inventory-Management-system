# TypeScript Worker staging database verification

Verification date: 2027-01-01

This record separates checks against the staging database from TypeScript Worker
HTTP integration tests. A successful database-role/RLS check does not prove that
the Worker routes have been executed against PostgreSQL.

## Cloudflare Hyperdrive target

The existing Hyperdrive configuration was read through the Cloudflare API.
Sensitive connection fields were deliberately excluded from the inspection.

- Configuration: `inventory-saas-neon-staging`
- Binding ID: `342919aac3774d91a3810b566e744925`
- Database: `inventory_db`
- Origin database role: `inventory_app`
- Neon endpoint: `ep-withered-credit-bjbk3vmz`
- Neon branch: `br-late-cherry-bjz0rxqe`
  (`tenant-aware-fk-ci-rehearsal-2026-12-31`)
- Hyperdrive connection limit: 20
- Hyperdrive SQL caching: disabled

The endpoint resolves to the isolated rehearsal branch, not the production
(default) branch.

## Verified with the actual application database role

A read-only query was run against the same Neon endpoint using
`inventory_app`. PostgreSQL reported:

- `rolsuper = false`
- `rolbypassrls = false`

The following tenant-owned tables had both row-level security enabled and
`FORCE ROW LEVEL SECURITY` enabled, with policies bound to the
transaction-local `app.current_tenant_id` setting:

- categories
- customers
- order_items
- orders
- payment_transactions
- products
- stock_movements
- suppliers

Visibility checks through `inventory_app` returned:

| Context | Products | Customers | Orders | Payments |
| --- | ---: | ---: | ---: | ---: |
| No tenant context | 0 | 0 | 0 | 0 |
| Tenant 1 | 5 | 4 | 4 | 3 |
| Tenant 2 | 0 | 0 | 0 | 0 |

This verifies default-deny behavior when the tenant context is absent and
tenant-scoped visibility for the existing staging data. Tenant 2 currently has
no seeded records, so a populated two-tenant cross-read/write test remains
necessary.

## Migration state requiring reconciliation

The staging branch reports Alembic revision `20261231_0005`. The partial unique
index `uq_payment_transactions_one_pending_per_order` is present, but it was
previously created manually during the isolated rehearsal. Revision
`20270101_0006` is therefore not yet recorded as applied on this branch.

Before declaring the staging schema migration-complete, reconcile this state
using a controlled migration rehearsal so that Alembic history and actual
schema state agree. Do not apply this to the production/default branch without
explicit approval.

## What this does not prove

- The TypeScript Worker has not yet been run over HTTP against this Neon branch.
- TypeScript route SQL, transaction behavior, and concurrency have not yet
  been exercised end-to-end against PostgreSQL.
- The deployed Python Worker is a separate runtime and does not establish
  TypeScript Worker deployment or readiness.
- No production deployment or production database mutation was performed.

The next integration milestone is to run the TypeScript Worker in a local
Cloudflare runtime with a staging-only database connection, then exercise
registration, product creation/opening stock, stock reservation under
concurrency, tenant isolation, payment reconciliation, and cancellation.
