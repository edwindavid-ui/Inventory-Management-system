# Inventory Management SaaS Backend

A FastAPI and PostgreSQL backend for inventory, orders, Paystack customer payments, and multi-business SaaS operations.

> **Status:** Active work in progress. This branch is not approved for production traffic. Review the migration and release blockers in [SECURITY_AND_SAAS_ROADMAP.md](SECURITY_AND_SAAS_ROADMAP.md).

## Stack

- FastAPI, Pydantic and SQLAlchemy 2
- Neon PostgreSQL with Alembic migrations
- Cloudflare Python Workers for the API runtime, with Hyperdrive for PostgreSQL connectivity
- JWT access tokens, Argon2 password hashing and rotating refresh sessions
- Paystack order-payment initialization and signed webhooks
- Redis-backed rate limiting and tenant-versioned analytics caching in the conventional container runtime
- Docker and GitHub Actions CI

## Core capabilities

- Tenant-scoped products, categories, suppliers, customers, orders, payments and stock movements.
- Business registration/login and owner/admin/manager/staff membership roles.
- Request-level tenant membership validation and ORM query/write isolation.
- Transactional stock reservation, order-item updates and cancellation restoration.
- Paystack webhook signature validation, provider-side verification and idempotent payment updates.
- Dashboard, sales history, product/category/customer performance, recommendations, stock movement history, and cautious revenue/inventory forecasts.

## Hosting architecture

- **Database:** Neon PostgreSQL, project `inventory-management-system`, database `inventory_db`, runtime role `inventory_app`.
- **API runtime:** a dedicated Cloudflare Worker named `inventory-management-api`.
- **Database connection:** Cloudflare Hyperdrive binding `HYPERDRIVE` using the Neon staging/rehearsal branch and direct (non-pooler) origin endpoint. Hyperdrive performs upstream pooling; its SQL cache is disabled for consistency.
- **Production safety:** the Worker config does not point at the Neon production/default branch. Production schema/data have not been switched or migrated by this Worker work.

The Hyperdrive configuration exists in Cloudflare and the binding is declared in `wrangler.jsonc`. The Worker itself has not been deployed yet. Deployment must wait for a successful Worker bundle/runtime check and the Cloudflare deployment credential plus required staging secrets. No Ukaegbu Worker is reused or modified.

For the full staging setup and deployment boundary, see [Cloudflare Workers staging runtime](docs/CLOUDFLARE_WORKERS_STAGING.md).

## Local setup

1. Use Python 3.12 for the Docker/container runtime.
2. Copy `.env.example` to `.env` and set `DATABASE_URL` to a Neon or local PostgreSQL connection string.
3. Install the container/local dependencies:

   ```bash
   python -m pip install -r requirements-docker.txt
   ```

4. Database initialization:
   - The provisioned Neon production database has its legacy schema and tenant migration at Alembic revision `20261231_0001`. **Do not rerun** `database/legacy_schema.sql` or manually reapply that revision there.
   - For an existing pre-SaaS PostgreSQL database, take a backup and run `python src/create_tables.py` after configuring `DATABASE_URL`.
   - For a brand-new empty PostgreSQL database, first run `psql "$DATABASE_URL" -f database/legacy_schema.sql`, then `python src/create_tables.py`.
   - The bootstrap SQL is only for an empty database. Do not run it against an existing installation.

5. Start the API:

   ```bash
   PYTHONPATH=src uvicorn maiin:app --reload
   ```

The API exposes Swagger documentation at `/docs`, liveness at `/health`, and readiness at `/ready`.

## Cloudflare Worker development

The Worker entrypoint is `src/cloudflare_worker.py`; application modules live under `src/` so local development environments and test files are not included in the Worker upload.

```bash
uv sync --dev
uv run pywrangler dev
uv run pywrangler deploy --dry-run
```

The Worker uses `pg8000` through Hyperdrive. The Docker/local runtime continues to use `DATABASE_URL` and the PostgreSQL driver in `requirements-docker.txt`.

## First business owner

The migration creates a `legacy-business` tenant and backfills existing inventory rows into it. It does not create a user or password.

For the first owner of the legacy business:

1. Set a strong `LEGACY_TENANT_CLAIM_SECRET` (at least 32 characters) in the server environment.
2. Call `POST /auth/claim-legacy` once with that secret, the owner email/password, and the desired business display name.
3. Remove or rotate the claim secret after successful ownership setup.

New businesses register through `POST /auth/register`. Login requires email, password, and business slug.

## Authentication

Send the returned access token on protected routes:

```http
Authorization: Bearer <access_token>
```

Use `POST /auth/refresh` to rotate refresh tokens. Store refresh tokens securely; a reused rotated token revokes active refresh sessions for that user and business.

Owners/admins manage memberships through `/auth/members`. Staff permissions are deliberately restricted.

## Paystack

Customer order payments remain separate from business subscription billing.

- Configure `PAYSTACK_SECRET_KEY` for server-side transaction verification.
- Prefer the timestamped `Paystack-Signature` header and configure `PAYSTACK_WEBHOOK_SECRET` (`whsec_...`). During secret rotation, set `PAYSTACK_WEBHOOK_SECRET_PREVIOUS` for the overlap window and remove it after the old secret expires.
- The deprecated `X-Paystack-Signature` is accepted only when the new header is absent during rollout.
- Use `POST /payments/reference/{reference}/verify` to reconcile an initialization attempt when the network response is uncertain.
- Never put Paystack secrets in frontend code or commit them.

Business subscription tables exist separately, but `BUSINESS_BILLING_ENABLED=false` by default and subscription charges are not implemented.

## Docker

```bash
docker build -t inventory-management-backend .
docker run --env-file .env -p 8000:8000 inventory-management-backend
```

The image runs as a non-root user and includes a health check.

## Tests and CI

```bash
python -m pytest -q
```

GitHub Actions compiles Python, builds the Docker image, runs automated tests, and uses a PostgreSQL 16 service to rehearse the legacy tenant migration, verify data backfill/tenant isolation/concurrent stock reservation, then downgrade and upgrade again. A separate Cloudflare Worker workflow validates the Python bundle size and runtime startup.

## Important configuration

See `.env.example` for the complete variable list. Set `CORS_ALLOWED_ORIGINS` to the exact frontend origins in production; wildcard origins are not enabled. Production rate limiting requires `REDIS_URL`; the API fails closed if Redis is not configured or unavailable. The current Cloudflare staging Worker deliberately does not bundle Redis, so its local in-isolate limiter is for staging validation only—not a globally coordinated production quota. Enable `TRUST_PROXY_HEADERS=true` only when the origin is reachable exclusively through trusted Cloudflare proxies.
