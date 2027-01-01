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
(default) branch. The TypeScript Worker's Wrangler configuration references
this Hyperdrive binding, but the TypeScript Worker itself is not yet deployed.

## Latest verification with the actual application database role

A fresh read-only query was run against the isolated Neon staging branch using
`inventory_app`. PostgreSQL reported:

- Current role: `inventory_app`
- `rolsuper = false`
- `rolbypassrls = false`
- Alembic revision: `20270101_0006`
- With no tenant context, visible products, orders, and payment transactions
  were all zero.

The following tenant-owned tables were previously verified to have both
row-level security and `FORCE ROW LEVEL SECURITY` enabled, with policies
bound to the transaction-local `app.current_tenant_id` setting:

- categories
- customers
- order_items
- orders
- payment_transactions
- products
- stock_movements
- suppliers

Earlier tenant-context checks showed tenant-scoped visibility for the seeded
staging records. Tenant 2 currently has no seeded records, so a populated
two-tenant cross-read/write test remains necessary.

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
changed. The latest read-only query as `inventory_app` reconfirmed revision
`20270101_0006` and confirmed the role does not bypass RLS.

The production/default branch was not touched.

## TypeScript route-to-PostgreSQL integration in CI

The Backend CI workflow runs
`worker-ts/test/postgres.integration.test.ts` after applying all Alembic
migrations (including revision `20270101_0006`) and granting a restricted
`inventory_app_ci` role.

On commit `2bc99ec5a9cf01354ada59773436f5e3f4966735`, the suite passed all
9 tests against the CI PostgreSQL 16 service. It executes the actual Hono
route handlers through the PostgreSQL driver and verifies:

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
- Concurrent payment confirmation is serialized against order cancellation
  and order-item edits; the order/payment state and stock remain consistent.

This is real route-to-PostgreSQL integration, not a mocked database test.
It is still a Node.js test process using the same route modules and
`node-postgres` adapter; it is not yet a request served by Wrangler inside
the Cloudflare Workers runtime or a request against the Neon staging endpoint.

## Cloudflare runtime inventory

A read-only Cloudflare API inventory confirmed that
`inventory-management-api-v2-staging` does not yet exist as a deployed
Worker. The deployment attempt in CI was skipped because the repository does
not have the `CLOUDFLARE_API_TOKEN` Actions secret configured. The CI log
explicitly shows the token environment variable was empty; no deployment API
request was made. The deployed `inventory-management-api` is a separate Python Worker;
its staging settings reference the same Hyperdrive configuration, but that
does not validate the TypeScript Worker runtime.

The TypeScript Worker dry-run build passed in CI and reported the intended
Hyperdrive and rate-limit bindings. CI also uploaded a verified bundle artifact
(`inventory-management-api-v2-staging-bundle`). A dry-run is not a deployment
or an HTTP runtime test. No TypeScript Worker deployment was performed.

## What remains

- Add a narrowly scoped `CLOUDFLARE_API_TOKEN` repository Actions secret with
  permission to deploy Workers in the target Cloudflare account. The user has
  approved staging deployment; the current blocker is missing CI credentials.
- Re-run the TypeScript Worker workflow after the secret is configured, then
  verify that the separate staging Worker is actually present in Cloudflare.
- Run the TypeScript Worker inside Cloudflare against the isolated Neon
  staging branch and verify `/health` and `/ready`.
- Verify authentication, tenant isolation, and inventory/order/payment flows
  through actual HTTP requests.
- Measure response latency and concurrency under representative load.
- Seed a second tenant on the isolated staging branch for populated
  cross-tenant verification.

No production deployment or production database mutation was performed.
