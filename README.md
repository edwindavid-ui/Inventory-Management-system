# Inventory Management SaaS Backend

A FastAPI and PostgreSQL backend for inventory, orders, Paystack customer payments, and multi-business SaaS operations.

> **Status:** Active work in progress. This branch is not approved for production deployment. Review the migration and release blockers in [SECURITY_AND_SAAS_ROADMAP.md](SECURITY_AND_SAAS_ROADMAP.md).

## Stack

- FastAPI, Pydantic, SQLAlchemy 2
- PostgreSQL and Alembic migrations
- JWT access tokens, Argon2 password hashing, rotating refresh sessions
- Paystack order-payment initialization and signed webhooks
- Redis-backed rate limiting and tenant-versioned analytics caching
- Docker and GitHub Actions CI

## Core capabilities

- Tenant-scoped products, categories, suppliers, customers, orders, payments, and stock movements.
- Business registration/login and owner/admin/manager/staff membership roles.
- Request-level tenant membership validation and ORM query/write isolation.
- Transactional stock reservation, order-item updates, and cancellation restoration.
- Paystack webhook signature validation, provider-side verification, and idempotent payment updates.
- Dashboard, sales history, product/category/customer performance, recommendations, stock movement history, and cautious revenue/inventory forecasts.

## Local setup

1. Use Python 3.12 and PostgreSQL.
2. Copy `.env.example` to `.env` and configure the required values.
3. Install dependencies:

   ```bash
   python -m pip install -r requirements.txt
   ```

4. Apply database migrations:

   - **Existing pre-SaaS database:** back it up, then run `python create_tables.py`.
   - **Brand-new empty database:** first create the legacy inventory tables with `psql "$DATABASE_URL" -f database/legacy_schema.sql`, then run `python create_tables.py`.

   The bootstrap SQL is only for an empty database. Do not run it against an existing installation.

5. Start the API:

   ```bash
   uvicorn maiin:app --reload
   ```

The API exposes Swagger documentation at `/docs`, liveness at `/health`, and readiness at `/ready`.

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
- Prefer the timestamped `Paystack-Signature` header and configure `PAYSTACK_WEBHOOK_SECRET` (`whsec_...`).
- The deprecated `X-Paystack-Signature` is accepted only when the new header is absent during rollout.
- Use `POST /payments/reference/{reference}/verify` to reconcile an initialization attempt when the network response is uncertain.
- Never put Paystack secrets in frontend code or commit them.

Business subscription tables exist separately, but `BUSINESS_BILLING_ENABLED=false` by default and subscription charges are not implemented.

## Docker

Build and run:

```bash
docker build -t inventory-management-backend .
docker run --env-file .env -p 8000:8000 inventory-management-backend
```

The image runs as a non-root user and includes a health check.

## Tests and CI

```bash
python -m pytest -q
```

GitHub Actions compiles Python, builds the Docker image, runs automated tests, and uses a PostgreSQL 16 service to rehearse the legacy tenant migration, verify data backfill/tenant isolation/concurrent stock reservation, then downgrade and upgrade again.

## Important configuration

See `.env.example` for the complete variable list. Production rate limiting requires `REDIS_URL`; the API fails closed if Redis is not configured or unavailable. Enable `TRUST_PROXY_HEADERS=true` only when the origin is reachable exclusively through trusted Cloudflare proxies.
