# TypeScript API contract — frontend integration

This is the authoritative frontend contract for the `rebuild/cloudflare-typescript-api` branch. The TypeScript Cloudflare Worker is the only operational API the frontend should call. Do not send browser requests directly to the Python/FastAPI backend.

## Environments

- Staging API: `https://inventory-management-api-v2-staging.princendukaihe799.workers.dev`
- Production API: not approved for this rebuild branch; do not use it for frontend integration.
- All requests outside local development must use HTTPS.
- JSON requests must send `Content-Type: application/json`.

## Authentication and tenant selection

Public routes:
- `POST /auth/register`
- `POST /auth/login`
- `POST /auth/refresh`

Authenticated routes:
- `GET /v2/me`
- `POST /v2/auth/logout`
- `GET /v2/auth/members`
- `POST /v2/auth/members`
- `PATCH /v2/auth/members/:membershipId`
- `DELETE /v2/auth/members/:membershipId`

Register body:
```json
{
  "business_name": "Example Store",
  "business_slug": "example-store",
  "email": "owner@example.com",
  "password": "minimum-12-characters"
}
```

Login body:
```json
{
  "email": "owner@example.com",
  "business_slug": "example-store",
  "password": "your-password"
}
```

Refresh/logout body:
```json
{ "refresh_token": "<opaque-refresh-token>" }
```

Send `Authorization: Bearer <access_token>` to authenticated routes. Access tokens are short-lived; refresh tokens are opaque and rotated. The client must implement a single-flight refresh operation and coordinate it across browser tabs. If refresh returns `401`, clear the stale token pair and require sign-in; never retry the same refresh token repeatedly.

The backend derives tenant identity from the verified token and active membership. Never send `tenant_id` to choose a business. A user switching businesses must authenticate for the selected business context.

Not exposed in this MVP: email verification, password-reset delivery, legacy-account claim, and subscription billing. These require separate email/billing workflows and are deliberately not fabricated under the $0 infrastructure constraint.

## Inventory and business records

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v2/products` | List tenant products |
| POST | `/v2/products` | Create a product |
| GET | `/v2/products/:productId` | Product detail |
| PATCH / PUT | `/v2/products/:productId` | Update product fields |
| DELETE | `/v2/products/:productId` | Delete only when there is no stock or order history; owner/admin |
| PATCH | `/v2/products/:productId/stock` | Adjust stock and write its ledger movement atomically |
| GET | `/v2/stock-movements` | List stock movements; optional `product_id` filter |
| GET | `/v2/categories` | List categories |
| POST | `/v2/categories` | Create a category |
| GET | `/v2/categories/:categoryId/products` | List products in a category |
| DELETE | `/v2/categories/:categoryId` | Delete only when no products use it; owner/admin |
| GET | `/v2/suppliers` | List suppliers |
| POST | `/v2/suppliers` | Create a supplier |
| GET | `/v2/suppliers/:supplierId` | Supplier detail |
| PATCH | `/v2/suppliers/:supplierId` | Update supplier fields |
| GET | `/v2/suppliers/:supplierId/products` | List products for a supplier |
| DELETE | `/v2/suppliers/:supplierId` | Delete only when no products use it; owner/admin |
| GET | `/v2/customers` | List customers |
| POST | `/v2/customers` | Create a customer |
| GET | `/v2/customers/:customerId` | Customer detail |
| PATCH / PUT | `/v2/customers/:customerId` | Update customer fields |
| GET | `/v2/customers/:customerId/orders` | Customer order history |
| DELETE | `/v2/customers/:customerId` | Delete only when no orders exist; owner/admin |

Product create fields: `name`, `quantity`, `price`, `category_id`, optional `supplier_id`.

Customer create fields: `full_name`, `email`, optional `phone`, `address`.

Supplier create fields: `name`, `email`, `phone`, optional `address`.

Stock adjustment body:
```json
{ "quantity_change": -2 }
```

Quantity change must be a non-zero integer from -1000 to 1000. A reduction cannot take stock below zero.

The `PUT` product/customer routes are compatibility aliases for the same validated update handler as `PATCH`; they currently accept the same partial field set rather than enforcing full-resource replacement.

## Orders

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v2/orders` | List tenant orders; optional `status` filter |
| POST | `/v2/orders` | Create an order |
| GET | `/v2/orders/:orderId` | Order detail, items, total and payment state |
| DELETE | `/v2/orders/:orderId` | Delete only a pending order with no items or payment history; owner/admin |
| POST | `/v2/orders/:orderId/items` | Add item and reserve stock atomically |
| PATCH | `/v2/orders/:orderId/items/:itemId` | Change quantity and adjust reserved stock atomically |
| PATCH | `/v2/orders/:orderId/status` | Apply guarded fulfilment/cancellation transitions |

Create-order body:
```json
{ "customer_id": 123 }
```

Add-item body:
```json
{ "product_id": 456, "quantity": 2 }
```

Order statuses: `pending`, `processing`, `shipped`, `delivered`, `cancelled`. Payment status is server-controlled; the client must never mark an order paid.

## Payments

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v2/payments` | Tenant payment history; bounded offset pagination |
| GET | `/v2/payments/:transactionId` | Tenant payment transaction detail |
| POST | `/v2/payments/initialize` | Initialize a Paystack payment for an eligible order |
| POST | `/v2/payments/:reference/verify` | Reconcile a pending/uncertain Paystack payment |
| POST | `/payments/webhook` | Paystack server-to-server webhook; never call from browser code |

Initialize body:
```json
{ "order_id": 123 }
```

The server calculates the amount from the order's items. Never send an amount or mark a payment successful from the client. Keep the returned `reference` if initialization times out and reconcile it through the verify route or wait for the signed webhook. Do not create another payment attempt simply because the browser did not receive a response.

A verified charge against a cancelled order or a second successful charge can return `requires_refund: true`; this requires operational refund handling.

There is no generic `Idempotency-Key` replay store for every mutation yet. Payment initialization is protected by the one-pending-payment-per-order constraint and webhook processing is idempotent. For other POST/PATCH requests, prevent duplicate submits in the UI and reconcile by refetching after an uncertain timeout rather than blindly retrying.

## Analytics and reporting

All analytics routes are tenant-scoped, read-only, and bounded:

| Method | Path | Query parameters |
| --- | --- | --- |
| GET | `/v2/analytics/dashboard` | `low_stock_threshold` 1–100, default 5 |
| GET | `/v2/analytics/sales` | `period=day|week|month|year`, `days` 1–730 |
| GET | `/v2/analytics/products/performance` | `limit` 1–100, default 10 |
| GET | `/v2/analytics/recommendations` | `low_stock_threshold` 1–100, default 5 |
| GET | `/v2/analytics/customers/performance` | `limit` 1–100, default 20 |
| GET | `/v2/analytics/categories/performance` | `limit` 1–100, default 20 |
| GET | `/v2/analytics/inventory/depletion-forecast` | `history_days` 7–365, default 30 |
| GET | `/v2/analytics/stock-movements` | optional `product_id`, `skip` >=0, `limit` 1–500 |
| GET | `/v2/analytics/forecast` | `horizon_days` 1–30, `history_days` 14–365 |

Forecasts are directional baselines, not guarantees. Revenue is based on successful payment transactions. Inventory valuation uses current sale prices, not purchase cost. Stock depletion estimates use paid orders with recorded stock reservations and do not model seasonality or supplier lead times. The sales forecast requires at least seven active sales days.

## Pagination contract

Offset pagination remains supported for compatibility:
- `skip` defaults to 0.
- `limit` defaults to the route-specific value and is bounded to 1–100 on core collections.
- Offset-mode collection responses remain arrays.

Cursor mode is opt-in with `pagination=cursor`:
```
GET /v2/products?pagination=cursor&limit=25
GET /v2/products?pagination=cursor&limit=25&cursor=<next_cursor>
```

Cursor-mode response:
```json
{
  "items": [],
  "next_cursor": null,
  "has_more": false
}
```

Cursor pagination is implemented for products, customers, suppliers, orders, stock movements, category products, supplier products and customer order history. Cursors are HMAC-signed and bound to tenant, resource and relevant filters. Do not edit, decode or reuse a cursor across businesses or filters. Use the returned `next_cursor` unchanged. Do not combine `skip` with cursor mode. Payments and analytics stock-movement history currently use bounded offset pagination.

## Roles and destructive actions

- Owner/admin: full operational access, including destructive delete routes.
- Manager: operational write access, but not destructive delete routes.
- Staff: limited operational access; server-side route permissions remain authoritative.

Do not hide a permission error by retrying with a different HTTP method.

## Errors and client retry behavior

Responses use JSON with a `detail` field for errors.

| HTTP | Meaning | Client behavior |
| --- | --- | --- |
| 400 | Invalid operation/state | Show message; do not retry unchanged |
| 401 | Missing/invalid/expired token | Attempt one coordinated refresh, otherwise sign in |
| 403 | Role/permission denied | Show access-denied state |
| 404 | Resource not found in this business | Refresh relevant data |
| 409 | Conflict, duplicate, or guarded state transition | Refresh resource and explain conflict |
| 422 | Validation or cursor error | Correct request; do not retry unchanged |
| 429 | Edge rate limit | Respect retry guidance and back off |
| 502/504 | External provider/network uncertainty | Preserve payment reference and reconcile |
| 503 | Dependency/configuration unavailable | Show temporary-unavailable state and retry with backoff |

## Security, caching and operational boundaries

- Tenant IDs are derived from verified identity and PostgreSQL RLS context.
- All operational writes go through the TypeScript Worker. Python/FastAPI must not become a second writer for products, stock, orders, payments or authentication.
- Responses currently use `Cache-Control: no-store`; the frontend should not assume browser/shared caching. No Redis or paid cache/queue service is required for this contract.
- The staging Worker uses Cloudflare Smart Placement so Cloudflare can move database-heavy execution closer to the upstream when traffic data supports it; this is automatic and may take time to analyze traffic.
- The Worker adds `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a restrictive `Permissions-Policy`, and HSTS on HTTPS responses.
- Responses include `X-Request-ID` for support/debug correlation. Include it when reporting an API failure; do not put secrets in it.
- Mutating API requests with a declared `Content-Length` above 1 MiB are rejected with `413`. Keep request payloads compact.
- Authentication endpoints use an approximate Cloudflare rate limit of 10 attempts per minute per source IP. Authenticated API requests use an approximate 120 weighted units per minute per tenant/user: ordinary reads cost 1, writes cost 2, analytics reads cost 4, and payment initialization costs 5. Both are location-local edge defenses, not globally strict quotas; do not treat them as the only abuse-control layer.
- CORS is restricted by the Worker environment's `CORS_ALLOWED_ORIGINS`. Staging currently allows `localhost:3000`, `localhost:5173`, and their `127.0.0.1` equivalents. Add the final hosted frontend origin explicitly when it exists; do not use a wildcard with credentials.
- Do not expose secrets, tokens, Paystack keys or tenant identifiers in logs or client-side bundles.
- The frontend must use the staging API until production is explicitly approved.
