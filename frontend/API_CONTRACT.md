# Frontend ↔ Backend API Contract

This document records the live TypeScript Worker contract inspected from `worker-ts/src/index.ts`, `auth.ts`, `inventory.ts`, `orders.ts` and `analytics.ts`. The frontend must follow these routes and payloads; it must not invent endpoints or call the Python service for operational data.

## Base URL

- Local development: set `VITE_API_BASE_URL` to the local Worker URL (normally `http://localhost:8787`).
- Staging default: `https://inventory-management-api-v2-staging.princendukaihe799.workers.dev`.
- Production: set the Pages environment variable to the production Worker URL only after production API and CORS configuration are approved.

## Authentication

All authentication routes below are public and use JSON.

### Register
`POST /auth/register`

Request:
```json
{
  "business_name": "Acme Stores",
  "business_slug": "acme-stores",
  "email": "owner@example.com",
  "password": "at-least-12-characters"
}
```
Returns HTTP 201 with `access_token`, `token_type`, `expires_in`, `refresh_token`, `refresh_expires_at`, `tenant { id, name, slug }`, and `user { id, email, role }`.

### Login
`POST /auth/login`

Request:
```json
{
  "email": "owner@example.com",
  "password": "your-password",
  "business_slug": "acme-stores"
}
```
Returns the same session shape as registration. Business slug is required to identify the workspace.

### Refresh
`POST /auth/refresh`

Request: `{ "refresh_token": "..." }`. Returns a rotated access and refresh token pair. Refresh tokens are single-use; the frontend must replace the old token immediately.

### Authenticated requests
Send `Authorization: Bearer <access_token>` to all `/v2/*` routes. Access tokens expire after 900 seconds. A 401 may be retried once only after a successful refresh. Never retry a mutation for network errors or 5xx responses.

### Current identity
`GET /v2/me` returns `{ user: { id, email }, business: { id }, role }`.

### Logout
`POST /v2/auth/logout` with bearer access token and `{ "refresh_token": "..." }`. Returns `{ "message": "Session revoked" }`.

## Data endpoints

- `GET /v2/analytics/dashboard` — dashboard metrics: `today.revenue`, `inventory.product_count`, `inventory.inventory_valuation_at_current_sale_prices`, `inventory.low_stock_count`, `inventory.out_of_stock_count`, `customers.total`, and order/payment counters.
- `GET /v2/products?limit=8` — legacy offset pagination returns a JSON array of products: `id, name, quantity, price, category_id, supplier_id`.
- `GET /v2/products?mode=cursor&limit=20` — cursor pagination returns `{ items, next_cursor, has_more }`.
- `GET /v2/categories` — JSON array of `{ id, name }`.
- `GET /v2/customers?limit=20` — JSON array of `{ id, full_name, email, phone, address }`.
- `GET /v2/suppliers?limit=20` — JSON array; inspect the route schema before adding supplier forms.
- `GET /v2/orders?limit=20` — JSON array of `id, customer_id, customer_name, customer_email, status, payment_status`.
- `GET /v2/orders/:orderId` — order detail including `items` and `total_amount`.
- `GET /v2/payments` and `GET /v2/payments/:transactionId` — payment transaction records.
- Analytics routes are under `/v2/analytics/*`; inspect response definitions before building each chart.

## Mutation rules

- Product creation: `POST /v2/products` with `name, quantity, price, category_id`, optional `supplier_id`.
- Product update: `PATCH /v2/products/:productId`; `PUT` is a compatibility alias.
- Stock adjustment: `PATCH /v2/products/:productId/stock` with non-zero integer `quantity_change`.
- Order creation: `POST /v2/orders` with `customer_id`.
- Add order item: `POST /v2/orders/:orderId/items` with `product_id, quantity`. The backend reserves stock.
- Payment initialization: `POST /v2/payments/initialize`; inspect `payments.ts` before wiring the checkout UX. Never expose Paystack secret keys in the browser.
- Product/customer/category/supplier/order deletion has role and state restrictions. The backend is authoritative.

## Security and tenancy

The browser never sends a tenant ID as authority. Tenant identity comes from the verified JWT and database row-level security. Do not put secret keys in `VITE_*` variables. The frontend uses the TypeScript Worker as its only operational API.
