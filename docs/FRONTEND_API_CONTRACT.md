# Frontend API Contract (current branch)

This document describes the routes and behavior currently implemented in `maiin.py`, `auth_api.py`, and `analytics_api.py`. It is a snapshot of the feature branch, not a promise that every legacy route is a permanent public API. Confirm the deployed OpenAPI schema before production integration.

> **Rebuild branch status (TypeScript Worker):** This document originally described the Python/FastAPI feature branch. The separate `rebuild/cloudflare-typescript-api` branch currently implements only the v2 routes listed below. Do not treat the broader Python route inventory later in this document as implemented by the TypeScript Worker.

## TypeScript Worker v2 — currently implemented contract

Base prefix: `/v2` for authenticated business routes. Public authentication routes use `/auth`.

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | Public | Liveness check; no database query |
| GET | `/ready` | Public | Database connectivity check |
| POST | `/auth/register` | Public + edge rate limit | Create a business, owner, membership and refresh session |
| POST | `/auth/login` | Public + edge rate limit | Authenticate email/password against business slug |
| POST | `/auth/refresh` | Public + edge rate limit | Rotate an opaque refresh token |
| GET | `/v2/me` | Bearer | Current user, business ID and role |
| POST | `/v2/auth/logout` | Bearer | Revoke the supplied refresh session |
| GET | `/v2/auth/members` | Owner/admin | List members in the current business |
| POST | `/v2/auth/members` | Owner/admin | Add an existing account or create a new member |
| PATCH | `/v2/auth/members/{membership_id}` | Owner/admin | Change a member role and revoke their refresh sessions |
| DELETE | `/v2/auth/members/{membership_id}` | Owner/admin | Deactivate a member and revoke their refresh sessions |
| GET/POST | `/v2/products` | Bearer | List/create products |\n| PATCH | `/v2/products/{product_id}/stock` | Owner/admin/manager | Adjust stock by a non-zero quantity change; adjustment and stock ledger entry are atomic |\n| GET | `/v2/stock-movements` | Bearer | List tenant-scoped stock movement history with bounded pagination and optional `product_id` filter |
| GET/POST | `/v2/categories` | Bearer | List/create categories |
| GET/POST | `/v2/customers` | Bearer | List/create customers |\n| GET/POST | `/v2/orders` | Bearer | List/create orders; list supports bounded `skip`, `limit`, and `status` |\n| GET | `/v2/orders/{order_id}` | Bearer | Order details, items, total and payment status |\n| POST | `/v2/orders/{order_id}/items` | Bearer | Add an item, atomically reserve stock and write a stock-movement record |\n| PATCH | `/v2/orders/{order_id}/items/{item_id}` | Bearer | Change item quantity and adjust reserved stock atomically |\n| PATCH | `/v2/orders/{order_id}/status` | Bearer | Apply guarded fulfilment/cancellation transitions; cancellation restores reserved stock |

Registration request:
```json
{
  "business_name": "Example Store",
  "business_slug": "example-store",
  "email": "owner@example.com",
  "password": "minimum-12-characters"
}
```

Login request:
```json
{
  "email": "owner@example.com",
  "password": "your-password",
  "business_slug": "example-store"
}
```

Refresh and logout request:
```json
{ "refresh_token": "<opaque-refresh-token>" }
```

Authentication currently uses Argon2id with the same parameters as the Python backend, 15-minute access JWTs, and 30-day opaque refresh tokens stored as SHA-256 hashes. Refresh-token rotation detects replay and revokes active refresh sessions for that user/business. Access tokens are revalidated against active user, tenant and membership records on each protected request.

The Worker has a Cloudflare Rate Limiting binding configured for 10 authentication requests per minute per client IP and Cloudflare location. Cloudflare documents this limiter as approximate and location-local, not a globally strict counter. It is a first edge defense, not a replacement for a future shared/global abuse-control layer. If the binding is absent outside local development, public authentication fails closed with HTTP 503.

Member management is tenant-scoped. Owners can appoint admins; admins cannot appoint or manage other admins. Owner memberships cannot be changed or deactivated through these endpoints. A member role change or deactivation revokes that member's refresh sessions.

**Not yet implemented in the TypeScript Worker:** legacy-business claim, email verification/password reset, Paystack, analytics, Redis caching, and global/shared rate limiting. These remain separate milestones; do not wire a frontend to them until they exist and pass integration tests.

## Base URL and transport

- Use the API origin supplied by the deployment environment; do not hard-code a development tunnel.
- Use HTTPS outside local development.
- JSON request/response bodies use `Content-Type: application/json`.
- Authenticated requests must include `Authorization: Bearer <access_token>`.
- The backend derives business/tenant identity from the verified access token and active membership. Do not send a `tenant_id` to select a business or rely on a client-supplied tenant identifier.
- CORS origins are controlled by `CORS_ALLOWED_ORIGINS`. Production has no permissive default origin.
- Responses larger than the configured threshold may be GZip-compressed.

## Authentication lifecycle

### Register a business

`POST /auth/register` — public, rate-limited to 5 requests/hour/IP.

Request:
```json
{
  "business_name": "Example Store",
  "business_slug": "example-store",
  "email": "owner@example.com",
  "password": "minimum-12-characters"
}
```

Returns `201` with a token pair and the tenant/user summary. Email is normalized to lowercase. Duplicate email or slug returns `409`.

### Sign in

`POST /auth/login` — public, rate-limited to 10 requests/minute/IP.

Request:
```json
{
  "email": "owner@example.com",
  "password": "your-password",
  "business_slug": "example-store"
}
```

Returns an access token, opaque refresh token, access-token lifetime, refresh expiry, tenant and user details. Invalid credentials return `401`; a user without an active membership in that business receives `403`.

### Refresh

`POST /auth/refresh` — public, rate-limited to 30 requests/minute/IP.

Request: `{"refresh_token":"<opaque-refresh-token>"}`.

A successful refresh rotates the refresh token; replace both locally stored tokens with the returned pair. Reuse of an already-rotated token triggers session revocation and returns `401`. Store refresh tokens securely and never put them in URLs or logs.

The client must make refresh a single-flight operation: only one refresh request may run for a given stored refresh token at a time. Coordinate refresh across browser tabs/windows (for example, with the Web Locks API or a shared worker) so simultaneous refresh calls do not look like token theft. If a refresh returns `401`, clear the stale token pair and require sign-in; do not automatically retry the same refresh token.

A token revoked by logout or expiry also returns `401` when replayed, but does not revoke other active device sessions.

### Logout

`POST /auth/logout` — authenticated.

Request: `{"refresh_token":"<current-refresh-token>"}`.

Revokes the matching refresh session for the authenticated user and business. The current access JWT is not immediately deny-listed; it remains usable until its expiry, unless membership/user/business is deactivated or the role changes.

### Legacy business claim

`POST /auth/claim-legacy` — public, rate-limited to 5/hour/IP and disabled unless the server has a valid `LEGACY_TENANT_CLAIM_SECRET`.

This is an operational migration route, not normal signup. Do not expose the claim secret in frontend code.

## Team management

All routes below require an active owner/admin membership.

- `GET /auth/members` — list members.
- `POST /auth/members` — create a member or add an existing account to this business. Request: `{"email":"staff@example.com","role":"staff","password":"optional-for-new-account"}`. Password is required for a new account and must be omitted for an existing account. Roles: `admin`, `manager`, `staff`. Returns `201`.
- `PATCH /auth/members/{membership_id}` — change role. Request: `{"role":"manager"}`.
- `DELETE /auth/members/{membership_id}` — deactivate membership and revoke its refresh sessions.

Only the owner can appoint/manage admins. Admins cannot promote users to admin or manage existing admins. Owner membership cannot be changed/deactivated through these routes. A role change invalidates refresh sessions; the member must sign in again.

## Role permissions

| Role | Read | Create orders | Add order items | Initialize payment | Other operational writes | Delete |
| --- | --- | --- | --- | --- | --- | --- |
| owner | Yes | Yes | Yes | Yes | Yes | Yes, subject to route rules |
| admin | Yes | Yes | Yes | Yes | Yes | Yes, subject to route rules |
| manager | Yes | Yes | Yes | Yes | Yes | No |
| staff | Yes | Yes | Yes | Yes | No | No |

Route-specific business rules still apply regardless of role. For example, a payment can only be initialized for an eligible pending order.

## Inventory and commerce routes

All routes in this section require a bearer access token and are tenant-scoped.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/products?skip=0&limit=50` | List products; `limit` max 100 |
| POST | `/products` | Create product; fields: `name`, `quantity`, `price`, `category_id`, optional `supplier_id` |
| GET | `/products/{product_id}` | Product detail |
| PUT | `/products/{product_id}` | Replace product fields |
| PATCH | `/products/{product_id}/stock` | Adjust stock with non-zero `quantity_change` from -1000 to 1000 |
| DELETE | `/products/{product_id}` | Delete product, subject to stock-movement/history constraints |
| GET/POST | `/categories` | List/create categories |
| DELETE | `/categories/{category_id}` | Delete category, subject to related-record constraints |
| GET | `/categories/{category_id}/products` | Products in category |
| GET/POST | `/suppliers` | List/create suppliers |
| GET | `/suppliers/{supplier_id}/products` | Products supplied by supplier |
| DELETE | `/suppliers/{supplier_id}` | Delete supplier, subject to related-record constraints |
| GET/POST | `/customers` | List/create customers |
| GET | `/customers/{customer_id}` | Customer detail |
| PUT | `/customers/{customer_id}` | Replace customer fields |
| DELETE | `/customers/{customer_id}` | Delete customer, subject to related-record constraints |
| GET | `/customers/{customer_id}/orders` | Customer order history |
| GET/POST | `/orders` | List/create orders; list supports `status`, `skip`, `limit` (max 100) |
| GET | `/orders/{order_id}` | Order details, items and `payment_status` |
| POST | `/orders/{order_id}/items` | Add item; fields: `product_id`, `quantity` |
| PATCH | `/orders/{order_id}/items/{item_id}` | Change item quantity |
| PATCH | `/orders/{order_id}/status` | Transition order status |
| DELETE | `/orders/{order_id}` | Delete order, subject to payment/stock rules |

Product create/update fields: `name` (2–100 chars), `quantity` (>=0), `price` (>0), `category_id`, optional `supplier_id`. Customer fields: `full_name`, `email`, optional `phone` and `address`. Supplier create fields: `name`, `email`, `phone`, optional `address`. Order creation takes `customer_id`. Order item quantities must be 1–1000.

Several collection endpoints use bounded offset pagination. The verified query defaults are: products, categories, suppliers and customers use `skip=0&limit=50`; orders use `skip=0&limit=10`. Their maximum `limit` is 100. Do not assume every collection endpoint has the same response envelope or a `total` field; bind the response shape to the individual endpoint and confirm it from live OpenAPI before building shared pagination logic.

## Payments (Paystack)

- `POST /payments/initialize` — authenticated. Request: `{"order_id":123}`. Returns `authorization_url`, `access_code`, and generated `reference`. The backend calculates the amount from order items; never send an amount or mark an order paid from the client.
- `POST /payments/reference/{reference}/verify` — authenticated. No request body. Use to reconcile a pending/uncertain attempt. The backend verifies with Paystack and checks reference, amount and NGN currency before applying success.
- `GET /payments` and `GET /payments/{transaction_id}` — authenticated payment history/detail. The list accepts bounded `skip` and `limit` query parameters (default 10, maximum 100).
- `POST /payments/webhook` — Paystack server-to-server endpoint; no bearer token. Paystack signature verification is mandatory. Do not call this route from browser code.
- Legacy client-controlled payment status and transaction-creation routes are disabled (HTTP `410` and omitted from OpenAPI).

A timeout during initialization does not mean the payment failed. Preserve the returned reference from the error detail and reconcile using the verify route or wait for the signed webhook. Never create a second attempt just because the browser did not receive the first response. A verified payment for a cancelled order or duplicate successful charge can return `requires_refund: true`; this requires operational refund handling.

## Analytics and reports

All analytics routes require bearer authentication and are tenant-scoped:

- `GET /analytics/dashboard?low_stock_threshold=5`
- `GET /analytics/sales?period=day&days=30` — period: `day`, `week`, `month`, `year`; days 1–730.
- `GET /analytics/products/performance`
- `GET /analytics/recommendations`
- `GET /analytics/customers/performance`
- `GET /analytics/categories/performance`
- `GET /analytics/inventory/depletion-forecast`
- `GET /analytics/stock-movements`
- `GET /analytics/forecast`

Legacy reporting routes currently also exist under `/reports/*` (low-stock, inventory-value, stock-overview, orders, revenue). Prefer the analytics routes for new frontend work unless a specific report is required.

## Health and readiness

- `GET /health` — liveness response; does not prove database readiness.
- `GET /ready` — checks PostgreSQL and, in production, Redis. A `503` means the service is not ready.
- `GET /` — basic API status.

## Error handling and retry guidance

FastAPI validation errors use `422`. Common application responses include:

| Status | Meaning | Frontend behavior |
| --- | --- | --- |
| 400 | Invalid operation/business state | Show the returned `detail`; do not retry unchanged |
| 401 | Missing/invalid/expired token or inactive access | Attempt one refresh where appropriate; otherwise sign in |
| 403 | Authenticated but role/permission denied | Show access-denied state |
| 404 | Resource not found in this business | Refresh relevant data; do not probe another tenant |
| 409 | Conflict, duplicate, pending payment or state race | Refresh the resource and explain the conflict |
| 410 | Deliberately retired endpoint | Remove this client flow |
| 422 | Request validation failed | Map field errors to the form |
| 429 | Rate limit exceeded | Respect `Retry-After`; apply backoff |
| 502/504 | External payment provider or network uncertainty | Keep payment reference and reconcile; do not assume failure |
| 503 | Dependency/configuration unavailable | Show temporary-unavailable state and retry with backoff |

Most FastAPI errors return a JSON `detail` field; validation errors may return a structured `detail` array. Rate-limit responses include `Retry-After`. Auth and tenant traffic limits are enforced server-side; authenticated tenant/user traffic is limited to 120 requests/minute. In production, missing/unavailable Redis fails closed with `503` rather than silently disabling rate limits.

## Integration cautions / not yet production guarantees

- This contract has been assembled from source inspection and CI; it has not yet been validated by running the API over HTTP against the Neon staging branch.
- The Neon staging database uses the restricted `inventory_app` role and RLS; production/default Neon branch has not been migrated by this feature branch.
- Business subscription billing is feature-gated off. Do not build subscription checkout or enforcement UI against the subscription tables yet.
- No frontend should store credentials in localStorage without a threat-model decision. Prefer secure, HttpOnly, SameSite cookies if the deployment architecture is changed to support cookie-based refresh; the current endpoints return refresh tokens in JSON.
- The backend does not currently expose a universal paginated response envelope or a documented idempotency-key contract.
