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

## Migration history reconciliation

The partial unique index `uq_payment_transactions_one_pending_per_order`
had been created manually on this isolated staging branch before Alembic
revision `20270101_0006` was recorded. Before reconciling the history, a
guarded check confirmed all of the following:

- The branch was at revision `20261231_0005`.
- The exact partial unique index on `(tenant_id, order_id)` for
  `status = 'pending'` was present.
- No duplicate pending payment attempts existed.

Only after those checks, the staging branch's `alembic_version` record was
advanced to `20270101_0006`; no application rows or index definitions were
changed. A subsequent connection as `inventory_app` confirmed revision
`20270101_0006`, the index's presence, and `rolsuper OR rolbypassrls = false`.

The production/default branch was not touched.

## TypeScript route-to-PostgreSQL integration now in CI

The Backend CI workflow now runs `worker-ts/test/postgres.integration.test.ts`
after applying all Alembic migrations (including revision `20270101_0006`)
and granting a restricted `inventory_app_ci` role.

The route integration suite has passed against the CI PostgreSQL 16 service
(8 integration tests). It executes the actual Hono route handlers through the
PostgreSQL driver and verifies:

- Product creation and its opening-stock ledger entry.
- Cross-tenant product reads return 404; foreign-tenant category/customer
  references are rejected on writes.
- Two concurrent orders competing for the last unit result in one reservation
  and one conflict, with stock never becoming negative.
- Cancelling an unpaid order restores reserved stock and records a
  cancellation movement.
- A correctly signed Paystack webhook with the exact NGN amount marks the
  payment and order paid.
- A signed webhook with the wrong amount leaves the payment pending and order
  unpaid.
- A second successful charge is flagged for refund handling.

This is real route-to-PostgreSQL integration, not a mocked database test.
It is still a Node.js test process using the same route modules and
`node-postgres` adapter; it is not yet a request served by Wrangler inside the
Cloudflare Workers runtime or a request against the Neon staging endpoint.

## What this does not prove

- The TypeScript Worker has not yet been run over HTTP in Wrangler against the
  Neon staging branch.
- The TypeScript Worker has not been deployed to Cloudflare staging.
- Neon staging's Alembic version remains `20261231_0005`; the pending-payment
  index exists there but migration revision `20270101_0006` is not yet recorded.
- The deployed Python Worker is a separate runtime and does not establish
  TypeScript Worker deployment or readiness.
- No production deployment or production database mutation was performed.

The next integration milestone is to run the TypeScript Worker in a local
Cloudflare runtime against the isolated Neon staging branch, then verify
readiness, registration/authentication, and the same inventory/order flows
through HTTP.
