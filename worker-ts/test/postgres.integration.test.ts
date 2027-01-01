import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";

const authMock = vi.hoisted(() => ({
  identity: {
    userId: 1,
    tenantId: 0,
    role: "owner" as const,
    email: "integration-owner@example.test",
  },
}));

vi.mock("../src/security", () => ({
  loadActiveIdentity: vi.fn(async () => authMock.identity),
}));

import app from "../src/index";

const adminUrl = process.env.DATABASE_URL;
const appUrl = process.env.WORKER_TS_TEST_DATABASE_URL;

if (!adminUrl || !appUrl) {
  throw new Error("DATABASE_URL and WORKER_TS_TEST_DATABASE_URL are required for PostgreSQL integration tests");
}

const env = {
  APP_ENV: "test",
  JWT_SECRET_KEY: "integration-test-secret-that-is-long-enough",
  HYPERDRIVE: { connectionString: appUrl },
} as never;

let admin: Client;
let tenantId: number;
let otherTenantId: number;
let categoryId: number;
let customerId: number;
let otherTenantProductId: number;

async function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer integration-test-token");
  return app.request(path, { ...init, headers }, env);
}

async function createOrder(): Promise<number> {
  const response = await request("/v2/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ customer_id: customerId }),
  });
  expect(response.status).toBe(201);
  return (await response.json() as { id: number }).id;
}

async function createProduct(name: string, quantity: number): Promise<number> {
  const response = await request("/v2/products", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, quantity, price: 1250.5, category_id: categoryId }),
  });
  expect(response.status).toBe(201);
  return (await response.json() as { id: number }).id;
}

describe("TypeScript routes against real PostgreSQL", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();

    const suffix = crypto.randomUUID().replaceAll("-", "");
    const tenant = await admin.query(
      "INSERT INTO tenants(name, slug) VALUES ($1, $2) RETURNING id",
      ["TS integration tenant", "ts-integration-" + suffix],
    );
    tenantId = Number(tenant.rows[0].id);
    authMock.identity.tenantId = tenantId;

    const otherTenant = await admin.query(
      "INSERT INTO tenants(name, slug) VALUES ($1, $2) RETURNING id",
      ["TS isolation tenant", "ts-isolation-" + suffix],
    );
    otherTenantId = Number(otherTenant.rows[0].id);

    const category = await admin.query(
      "INSERT INTO categories(tenant_id, name) VALUES ($1, $2) RETURNING id",
      [tenantId, "Integration category " + suffix],
    );
    categoryId = Number(category.rows[0].id);

    const otherCategory = await admin.query(
      "INSERT INTO categories(tenant_id, name) VALUES ($1, $2) RETURNING id",
      [otherTenantId, "Other integration category " + suffix],
    );

    const customer = await admin.query(
      "INSERT INTO customers(tenant_id, full_name, email) VALUES ($1, $2, $3) RETURNING id",
      [tenantId, "Integration Customer", "customer-" + suffix + "@example.test"],
    );
    customerId = Number(customer.rows[0].id);

    const otherProduct = await admin.query(
      "INSERT INTO products(tenant_id, name, quantity, price, category_id) VALUES ($1, $2, 7, 100, $3) RETURNING id",
      [otherTenantId, "Private tenant product", Number(otherCategory.rows[0].id)],
    );
    otherTenantProductId = Number(otherProduct.rows[0].id);
  }, 30000);

  afterAll(async () => {
    if (admin) await admin.end();
  });

  it("creates a product and its opening-stock ledger entry atomically", async () => {
    const productId = await createProduct("Opening ledger integration product", 5);
    const result = await admin.query(
      "SELECT p.quantity, m.movement_type, m.quantity_change FROM products p JOIN stock_movements m ON m.tenant_id=p.tenant_id AND m.product_id=p.id WHERE p.tenant_id=$1 AND p.id=$2 AND m.reference_type='product' AND m.reference_id=p.id",
      [tenantId, productId],
    );
    expect(result.rows).toEqual([
      { quantity: 5, movement_type: "opening_stock", quantity_change: 5 },
    ]);
  });

  it("does not expose another tenant's product through a guessed identifier", async () => {
    const response = await request(`/v2/products/${otherTenantProductId}`);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ detail: "Product not found" });
  });

  it("prevents concurrent orders from overselling the last unit", async () => {
    const productId = await createProduct("Single-unit concurrency product", 1);
    const orderA = await createOrder();
    const orderB = await createOrder();

    const results = await Promise.all([
      request(`/v2/orders/${orderA}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ product_id: productId, quantity: 1 }),
      }),
      request(`/v2/orders/${orderB}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ product_id: productId, quantity: 1 }),
      }),
    ]);

    expect(results.map((response) => response.status).sort()).toEqual([201, 409]);
    const state = await admin.query(
      "SELECT p.quantity, (SELECT count(*) FROM order_items oi WHERE oi.tenant_id=p.tenant_id AND oi.product_id=p.id) AS reserved_lines, (SELECT count(*) FROM stock_movements sm WHERE sm.tenant_id=p.tenant_id AND sm.product_id=p.id AND sm.movement_type='order_reservation') AS reservations FROM products p WHERE p.tenant_id=$1 AND p.id=$2",
      [tenantId, productId],
    );
    expect(state.rows[0]).toEqual({ quantity: 0, reserved_lines: "1", reservations: "1" });
  }, 30000);

  it("restores reserved stock and writes a cancellation movement", async () => {
    const productId = await createProduct("Cancellation restoration product", 4);
    const orderId = await createOrder();
    const add = await request(`/v2/orders/${orderId}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product_id: productId, quantity: 2 }),
    });
    expect(add.status).toBe(201);

    const cancelled = await request(`/v2/orders/${orderId}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "cancelled" }),
    });
    expect(cancelled.status).toBe(200);

    const state = await admin.query(
      "SELECT p.quantity, o.status, (SELECT count(*) FROM stock_movements sm WHERE sm.tenant_id=p.tenant_id AND sm.product_id=p.id AND sm.movement_type='order_cancellation' AND sm.quantity_change=2) AS restorations FROM products p JOIN orders o ON o.tenant_id=p.tenant_id WHERE p.tenant_id=$1 AND p.id=$2 AND o.id=$3",
      [tenantId, productId, orderId],
    );
    expect(state.rows[0]).toEqual({ quantity: 4, status: "cancelled", restorations: "1" });
  }, 30000);
});
