# Cloudflare Workers staging runtime

## Architecture

- Worker name: `inventory-management-api` (kept separate from the two Ukaegbu Workers).
- Application entrypoint: `src/cloudflare_worker.py`, wrapping the existing FastAPI app in `src/maiin.py`.
- Database: Neon PostgreSQL staging branch through Cloudflare Hyperdrive.
- Hyperdrive binding: `HYPERDRIVE`, config ID `342919aac3774d91a3810b566e744925`.
- Database driver: `pg8000` through SQLAlchemy. The Worker-side SQLAlchemy engine uses `NullPool`; Hyperdrive owns upstream connection pooling. An `asyncio.Lock` serializes synchronous SQLAlchemy requests per Worker isolate, as required by the Python Workers socket runtime.
- Hyperdrive SQL caching is disabled so inventory writes, payment state and tenant-scoped reads are not served stale.
- The Hyperdrive origin uses the Neon direct (non-pooler) endpoint because Hyperdrive already pools connections.

The Wrangler configuration points only at the Neon staging/rehearsal branch. It does not point at the Neon production/default branch.

## Build and local runtime checks

Python Workers use Python 3.13+ and Pywrangler. The project manifest is `pyproject.toml`; `requirements-docker.txt` remains the dependency manifest for the conventional Docker build.

```bash
uv sync --dev
uv run pywrangler deploy --dry-run
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="postgresql://postgres:password@127.0.0.1:5432/inventory_db" uv run pywrangler dev
```

The CI build checks the generated Worker bundle against Cloudflare's 64 MiB uncompressed size limit, applies the migrations to an isolated PostgreSQL service, then exercises `/health`, `/ready`, business registration, password hashing/login and an authenticated tenant-scoped `/products` request through the local Hyperdrive emulator. Local `pywrangler dev` needs a local PostgreSQL connection string for Hyperdrive emulation; the environment variable shown above is a local-only setting and must never be used as a deployed database credential.

## Required staging secrets and variables

For automated staging deployment, add these GitHub repository Actions secrets:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `JWT_SECRET_KEY`
- Optional: `LEGACY_TENANT_CLAIM_SECRET`, `PAYSTACK_SECRET_KEY`, `PAYSTACK_WEBHOOK_SECRET`, `PAYSTACK_WEBHOOK_SECRET_PREVIOUS`, and `CORS_ALLOWED_ORIGINS`.

The Cloudflare API token needs Workers product-level Admin permission for the first creation of this new Worker. Once the Worker exists, future deployments can use an Editor-scoped token for this Worker. Keep the token in GitHub Actions secrets, never in Git.

Set these as Cloudflare Worker secrets before enabling authenticated/payment flows:

- `JWT_SECRET_KEY`: required; at least 32 characters.
- `LEGACY_TENANT_CLAIM_SECRET`: at least 32 characters if the legacy-claim endpoint is to be used.
- `PAYSTACK_SECRET_KEY`: Paystack test secret key for payment initialization/provider verification.
- `PAYSTACK_WEBHOOK_SECRET`: Paystack webhook signing secret.
- `CORS_ALLOWED_ORIGINS`: comma-separated exact frontend origins; do not use a wildcard with credentialed requests.

The Wrangler variables set `APP_ENV=staging`, `CLOUDFLARE_WORKERS=1` and `TRUST_PROXY_HEADERS=true`. The Worker adapter copies declared Wrangler vars/secrets from the Cloudflare `env` binding into the application's environment before importing FastAPI, because the existing API reads several settings through `os.getenv`. Do not put secret values in this file, Git, logs or chat.

## Runtime behavior and boundaries

- `/health` is a lightweight liveness endpoint and does not require a database connection.
- `/ready` performs a real PostgreSQL `SELECT 1` through Hyperdrive.
- The Worker does not run Alembic migrations at startup. Apply and verify migrations against Neon staging separately before deployment.
- Redis is intentionally not bundled into the Cloudflare Worker dependency set. Without a configured Redis service, analytics caching is bypassed and the staging-only in-isolate rate-limit fallback is used. Production mode continues to fail closed if its required Redis rate-limit service is missing. Do not treat the staging fallback as a globally coordinated production quota.
- Subscription billing remains disabled; customer order payments remain separate from SaaS subscription billing.
- This Worker configuration does not authorize a production database migration, PR merge or production deployment.
