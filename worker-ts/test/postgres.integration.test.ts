import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";

const authMock = vi.hoisted(() => ({
  identity: {
    userId: 1,
    tenantId: 0,
    role: "owner" as "owner" | "admin" | "manager" | "staff",
    email: "integration-owner@example.test",
  },
}));

vi.mock("../src/security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/security")>();
  return {
    ...actual,
    loadActiveIdentity: vi.fn(async () => authMock.identity),
  };
});

import app from "../src/index";

const adminUrl = process.env.DATABASE_URL;
const appUrl = process.env.WORKER_TS_TEST_DATABASE_URL;
let apiLimitSuccess = true;
const apiLimitCalls: Array<{ key: string; delta?: number }> = [];

const integrationDescribe = adminUrl && appUrl ? describe : describe.skip;

const env = {
  APP_ENV: "test",
  JWT_SECRET_KEY: "integration-test-secret-that-is-long-enough",
  HYPERDRIVE: { connectionString: appUrl },
  PAYSTACK_WEBHOOK_SECRET: "integration-paystack-secret",
  AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
  API_RATE_LIMITER: { limit: async ({ key, delta }: { key: string; delta?: number }) => { apiLimitCalls.push({ key, delta }); return { success: apiLimitSuccess }; } },
} as never;

let admin: Client;
let tenantId: number;
let otherTenantId: number;
let categoryId: number;
let otherCategoryId: number;
let customerId: number;
let otherTenantCustomerId: number;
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

integrationDescribe("TypeScript routes against real PostgreSQL", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl! });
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
    otherCategoryId = Number(otherCategory.rows[0].id);

    const customer = await admin.query(
      "INSERT INTO customers(tenant_id, full_name, email) VALUES ($1, $2, $3) RETURNING id",
      [tenantId, "Integration Customer", "customer-" + suffix + "@example.test"],
    );
    customerId = Number(customer.rows[0].id);

    const otherCustomer = await admin.query(
      "INSERT INTO customers(tenant_id, full_name, email) VALUES ($1, $2, $3) RETURNING id",
      [otherTenantId, "Other Tenant Customer", "other-customer-" + suffix + "@example.test"],
    );
    otherTenantCustomerId = Number(otherCustomer.rows[0].id);

    const otherProduct = await admin.query(
      "INSERT INTO products(tenant_id, name, quantity, price, category_id) VALUES ($1, $2, 7, 100, $3) RETURNING id",
      [otherTenantId, "Private tenant product", Number(otherCategory.rows[0].id)],
    );
    otherTenantProductId = Number(otherProduct.rows[0].id);
  }, 30000);

  afterAll(async () => {
    if (admin) await admin.end();
  });

  it("enforces per-tenant-user API rate limits after authentication", async () => {
    apiLimitSuccess = false;
    try {
      const response = await request("/v2/products");
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("60");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
      expect(response.headers.get("X-Request-ID")).toBeTruthy();
      expect(apiLimitCalls).toContainEqual({ key: "tenant:" + tenantId + ":user:1", delta: 1 });
    } finally {
      apiLimitSuccess = true;
    }

    const analyticsResponse = await request("/v2/analytics/dashboard");
    expect(analyticsResponse.status).toBe(200);
    expect(apiLimitCalls.some(call => call.delta === 4)).toBe(true);

    const paymentInit = await request("/v2/payments/initialize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(paymentInit.status).toBe(503); // Payment provider secret is intentionally absent in CI.
    expect(apiLimitCalls.some(call => call.delta === 5)).toBe(true);
  });

  it("paginates products with continuation, preserves offset mode, and rejects cross-tenant cursors", async () => {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const inserted = await admin.query(
      "INSERT INTO products(tenant_id, name, quantity, price, category_id) VALUES ($1, $2, 0, 100, $3), ($1, $4, 0, 100, $3), ($1, $5, 0, 100, $3) RETURNING id",
      [tenantId, "Cursor product A " + suffix, categoryId, "Cursor product B " + suffix, "Cursor product C " + suffix],
    );
    const first = await request("/v2/products?pagination=cursor&limit=2");
    expect(first.status).toBe(200);
    const firstPage = await first.json() as { items: Array<{id:number}>; next_cursor: string | null; has_more: boolean };
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.has_more).toBe(true);
    expect(firstPage.next_cursor).toBeTruthy();
    expect(firstPage.items.map(row => row.id)).toEqual(
      inserted.rows.map(row => Number(row.id)).sort((a,b) => b-a).slice(0,2),
    );

    const second = await request("/v2/products?pagination=cursor&limit=2&cursor=" + encodeURIComponent(firstPage.next_cursor!));
    expect(second.status).toBe(200);
    const secondPage = await second.json() as { items: Array<{id:number}>; next_cursor: string | null; has_more: boolean };
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.has_more).toBe(false);
    expect(secondPage.next_cursor).toBeNull();

    const offset = await request("/v2/products?skip=1&limit=2");
    expect(offset.status).toBe(200);
    expect(Array.isArray(await offset.json())).toBe(true);

    try {
      authMock.identity.tenantId = otherTenantId;
      const crossTenant = await request("/v2/products?pagination=cursor&limit=2&cursor=" + encodeURIComponent(firstPage.next_cursor!));
      expect(crossTenant.status).toBe(422);
    } finally {
      authMock.identity.tenantId = tenantId;
    }
  }, 30000);

  it("paginates customers and suppliers with cursor continuation", async () => {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    await admin.query(
      "INSERT INTO customers(tenant_id, full_name, email) VALUES ($1,$2,$3),($1,$4,$5),($1,$6,$7)",
      [tenantId, "Cursor Customer A " + suffix, "cursor-a-" + suffix + "@example.test",
       "Cursor Customer B " + suffix, "cursor-b-" + suffix + "@example.test",
       "Cursor Customer C " + suffix, "cursor-c-" + suffix + "@example.test"],
    );
    const customers = await request("/v2/customers?pagination=cursor&limit=3");
    expect(customers.status).toBe(200);
    const customerPage = await customers.json() as { items: unknown[]; next_cursor: string | null; has_more: boolean };
    expect(customerPage.items).toHaveLength(3);
    expect(customerPage.has_more).toBe(true);
    const customerNext = await request("/v2/customers?pagination=cursor&limit=3&cursor=" + encodeURIComponent(customerPage.next_cursor!));
    expect(customerNext.status).toBe(200);
    expect((await customerNext.json() as {items: unknown[]}).items).toHaveLength(1);

    await admin.query(
      "INSERT INTO suppliers(tenant_id, name, email, phone) VALUES ($1,$2,$3,$4),($1,$5,$6,$7),($1,$8,$9,$10)",
      [tenantId, "Cursor Supplier A " + suffix, "supplier-a-" + suffix + "@example.test", "+234800000001",
       "Cursor Supplier B " + suffix, "supplier-b-" + suffix + "@example.test", "+234800000002",
       "Cursor Supplier C " + suffix, "supplier-c-" + suffix + "@example.test", "+234800000003"],
    );
    const suppliers = await request("/v2/suppliers?pagination=cursor&limit=2");
    expect(suppliers.status).toBe(200);
    const supplierPage = await suppliers.json() as { items: unknown[]; next_cursor: string | null; has_more: boolean };
    expect(supplierPage.items).toHaveLength(2);
    expect(supplierPage.has_more).toBe(true);
    const supplierNext = await request("/v2/suppliers?pagination=cursor&limit=2&cursor=" + encodeURIComponent(supplierPage.next_cursor!));
    expect(supplierNext.status).toBe(200);
    expect((await supplierNext.json() as {items: unknown[]}).items).toHaveLength(1);
  }, 30000);

  it("binds order cursors to the status filter and paginates orders", async () => {
    const orderA = await createOrder();
    const orderB = await createOrder();
    const orderC = await createOrder();
    await admin.query("UPDATE orders SET status='processing' WHERE tenant_id=$1 AND id=$2", [tenantId, orderC]);

    const first = await request("/v2/orders?pagination=cursor&limit=1&status=pending");
    expect(first.status).toBe(200);
    const page = await first.json() as { items: unknown[]; next_cursor: string | null; has_more: boolean };
    expect(page.items).toHaveLength(1);
    expect(page.has_more).toBe(true);
    const next = await request("/v2/orders?pagination=cursor&limit=1&status=pending&cursor=" + encodeURIComponent(page.next_cursor!));
    expect(next.status).toBe(200);
    expect((await next.json() as {items: unknown[]}).items).toHaveLength(1);

    const wrongFilter = await request("/v2/orders?pagination=cursor&limit=1&status=processing&cursor=" + encodeURIComponent(page.next_cursor!));
    expect(wrongFilter.status).toBe(422);
    expect(orderA).not.toBe(orderB);
  }, 30000);

  it("uses the id tie-breaker for stock movements sharing the same timestamp", async () => {
    const productId = await createProduct("Cursor stock movement product", 0);
    const timestamp = "2027-01-01T00:00:00.000Z";
    const inserted = await admin.query(
      "INSERT INTO stock_movements(tenant_id, product_id, product_name, movement_type, quantity_change, reference_type, reference_id, note, created_at) VALUES ($1,$2,$3,'manual_adjustment',1,'product',$2,'cursor tie A',$4), ($1,$2,$3,'manual_adjustment',2,'product',$2,'cursor tie B',$4), ($1,$2,$3,'manual_adjustment',3,'product',$2,'cursor tie C',$4) RETURNING id",
      [tenantId, productId, "Cursor stock movement product", timestamp],
    );
    const first = await request("/v2/stock-movements?pagination=cursor&limit=2&product_id=" + productId);
    expect(first.status).toBe(200);
    const page = await first.json() as { items: Array<{id:number}>; next_cursor: string | null; has_more: boolean };
    expect(page.items).toHaveLength(2);
    expect(page.has_more).toBe(true);
    expect(page.items.map(row => row.id)).toEqual(
      inserted.rows.map(row => Number(row.id)).sort((a,b) => b-a).slice(0,2),
    );
    const next = await request("/v2/stock-movements?pagination=cursor&limit=2&product_id=" + productId + "&cursor=" + encodeURIComponent(page.next_cursor!));
    expect(next.status).toBe(200);
    const finalPage = await next.json() as { items: Array<{id:number}>; next_cursor: string | null; has_more: boolean };
    expect(finalPage.items).toHaveLength(1);
    expect(finalPage.has_more).toBe(false);
    expect(finalPage.next_cursor).toBeNull();

    const wrongProduct = await request("/v2/stock-movements?pagination=cursor&limit=2&product_id=" + (productId + 1) + "&cursor=" + encodeURIComponent(page.next_cursor!));
    expect(wrongProduct.status).toBe(422);
  }, 30000);

  it("enforces tenant-scoped delete constraints and returns category/supplier product lists", async () => {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const supplier = await admin.query(
      "INSERT INTO suppliers(tenant_id, name, email, phone) VALUES ($1,$2,$3,$4) RETURNING id",
      [tenantId, "Delete constraint supplier " + suffix, "delete-supplier-" + suffix + "@example.test", "+234800000010"],
    );
    const supplierId = Number(supplier.rows[0].id);

    const relatedProduct = await admin.query(
      "INSERT INTO products(tenant_id, name, quantity, price, category_id, supplier_id) VALUES ($1,$2,0,100,$3,$4) RETURNING id",
      [tenantId, "Category supplier product " + suffix, categoryId, supplierId],
    );
    const relatedProductId = Number(relatedProduct.rows[0].id);
    await admin.query(
      "INSERT INTO stock_movements(tenant_id, product_id, product_name, movement_type, quantity_change, reference_type, reference_id, note) VALUES ($1,$2,$3,'manual_adjustment',1,'product',$2,'delete constraint fixture')",
      [tenantId, relatedProductId, "Category supplier product " + suffix],
    );

    const categoryProducts = await request("/v2/categories/" + categoryId + "/products?pagination=cursor&limit=10");
    expect(categoryProducts.status).toBe(200);
    expect((await categoryProducts.json() as {items:Array<{id:number}>}).items.some(row => row.id === relatedProductId)).toBe(true);

    const supplierProducts = await request("/v2/suppliers/" + supplierId + "/products?pagination=cursor&limit=10");
    expect(supplierProducts.status).toBe(200);
    expect((await supplierProducts.json() as {items:Array<{id:number}>}).items.map(row => row.id)).toContain(relatedProductId);

    const deleteReferencedProduct = await request("/v2/products/" + relatedProductId, { method: "DELETE" });
    expect(deleteReferencedProduct.status).toBe(409);
    const deleteReferencedCategory = await request("/v2/categories/" + categoryId, { method: "DELETE" });
    expect(deleteReferencedCategory.status).toBe(409);
    const deleteReferencedSupplier = await request("/v2/suppliers/" + supplierId, { method: "DELETE" });
    expect(deleteReferencedSupplier.status).toBe(409);

    const unusedProduct = await admin.query(
      "INSERT INTO products(tenant_id, name, quantity, price, category_id) VALUES ($1,$2,0,100,$3) RETURNING id",
      [tenantId, "Unused deletable product " + suffix, categoryId],
    );
    authMock.identity.role = "staff";
    let staffDelete: Response;
    try {
      staffDelete = await request("/v2/products/" + Number(unusedProduct.rows[0].id), { method: "DELETE" });
    } finally {
      authMock.identity.role = "owner";
    }
    expect(staffDelete!.status).toBe(403);
    const deleteUnusedProduct = await request("/v2/products/" + Number(unusedProduct.rows[0].id), { method: "DELETE" });
    expect(deleteUnusedProduct.status).toBe(200);

    const unusedCategory = await admin.query(
      "INSERT INTO categories(tenant_id, name) VALUES ($1,$2) RETURNING id",
      [tenantId, "Unused deletable category " + suffix],
    );
    const deleteUnusedCategory = await request("/v2/categories/" + Number(unusedCategory.rows[0].id), { method: "DELETE" });
    expect(deleteUnusedCategory.status).toBe(200);

    const unusedSupplier = await admin.query(
      "INSERT INTO suppliers(tenant_id, name, email, phone) VALUES ($1,$2,$3,$4) RETURNING id",
      [tenantId, "Unused deletable supplier " + suffix, "unused-supplier-" + suffix + "@example.test", "+234800000011"],
    );
    const deleteUnusedSupplier = await request("/v2/suppliers/" + Number(unusedSupplier.rows[0].id), { method: "DELETE" });
    expect(deleteUnusedSupplier.status).toBe(200);

    const unusedCustomer = await admin.query(
      "INSERT INTO customers(tenant_id, full_name, email) VALUES ($1,$2,$3) RETURNING id",
      [tenantId, "Unused deletable customer " + suffix, "unused-customer-" + suffix + "@example.test"],
    );
    const deleteUnusedCustomer = await request("/v2/customers/" + Number(unusedCustomer.rows[0].id), { method: "DELETE" });
    expect(deleteUnusedCustomer.status).toBe(200);

    const customerWithOrder = await admin.query(
      "INSERT INTO customers(tenant_id, full_name, email) VALUES ($1,$2,$3) RETURNING id",
      [tenantId, "Customer with order " + suffix, "customer-order-" + suffix + "@example.test"],
    );
    const customerWithOrderId = Number(customerWithOrder.rows[0].id);
    await admin.query(
      "INSERT INTO orders(tenant_id, customer_id, customer_name, customer_email, status, payment_status) VALUES ($1,$2,$3,$4,'pending','unpaid')",
      [tenantId, customerWithOrderId, "Customer with order", "customer-order-" + suffix + "@example.test"],
    );
    const deleteCustomerWithOrder = await request("/v2/customers/" + customerWithOrderId, { method: "DELETE" });
    expect(deleteCustomerWithOrder.status).toBe(409);
  }, 30000);

  it("returns customer order history and tenant-scoped payment history, and guards order deletion", async () => {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const customer = await admin.query(
      "INSERT INTO customers(tenant_id, full_name, email) VALUES ($1,$2,$3) RETURNING id",
      [tenantId, "History customer " + suffix, "history-" + suffix + "@example.test"],
    );
    const customerIdForHistory = Number(customer.rows[0].id);
    const product = await admin.query(
      "INSERT INTO products(tenant_id, name, quantity, price, category_id) VALUES ($1,$2,5,100,$3) RETURNING id",
      [tenantId, "History product " + suffix, categoryId],
    );
    const productIdForHistory = Number(product.rows[0].id);

    const orders = await admin.query(
      "INSERT INTO orders(tenant_id, customer_id, customer_name, customer_email, status, payment_status) VALUES ($1,$2,$3,$4,'pending','unpaid'),($1,$2,$3,$4,'pending','unpaid'),($1,$2,$3,$4,'processing','unpaid') RETURNING id,status",
      [tenantId, customerIdForHistory, "History customer", "history-" + suffix + "@example.test"],
    );
    const orderIds = orders.rows.map(row => Number(row.id));
    await admin.query(
      "INSERT INTO order_items(tenant_id, order_id, product_id, quantity, unit_price) VALUES ($1,$2,$3,1,100)",
      [tenantId, orderIds[1], productIdForHistory],
    );

    const firstHistory = await request("/v2/customers/" + customerIdForHistory + "/orders?pagination=cursor&limit=1");
    expect(firstHistory.status).toBe(200);
    const historyPage = await firstHistory.json() as {items:Array<{order_id:number}>;next_cursor:string|null;has_more:boolean};
    expect(historyPage.items).toHaveLength(1);
    expect(historyPage.has_more).toBe(true);
    const secondHistory = await request("/v2/customers/" + customerIdForHistory + "/orders?pagination=cursor&limit=1&cursor=" + encodeURIComponent(historyPage.next_cursor!));
    expect(secondHistory.status).toBe(200);
    expect((await secondHistory.json() as {items:Array<unknown>}).items).toHaveLength(1);

    const payment = await admin.query(
      "INSERT INTO payment_transactions(tenant_id, order_id, reference, amount, provider, status) VALUES ($1,$2,$3,100,'paystack','failed') RETURNING id",
      [tenantId, orderIds[0], "PAY-HISTORY-" + suffix],
    );
    const paymentList = await request("/v2/payments?skip=0&limit=10");
    expect(paymentList.status).toBe(200);
    expect((await paymentList.json() as Array<{id:number}>).some(row => row.id === Number(payment.rows[0].id))).toBe(true);
    const paymentDetail = await request("/v2/payments/" + Number(payment.rows[0].id));
    expect(paymentDetail.status).toBe(200);
    expect(await paymentDetail.json()).toMatchObject({ id: Number(payment.rows[0].id), order_id: orderIds[0], reference: "PAY-HISTORY-" + suffix });

    const emptyPending = await admin.query(
      "INSERT INTO orders(tenant_id, customer_id, customer_name, customer_email, status, payment_status) VALUES ($1,$2,'Empty pending','empty-pending@example.test','pending','unpaid') RETURNING id",
      [tenantId, customerIdForHistory],
    );
    const deleteEmpty = await request("/v2/orders/" + Number(emptyPending.rows[0].id), { method: "DELETE" });
    expect(deleteEmpty.status).toBe(200);

    const deleteWithItems = await request("/v2/orders/" + orderIds[1], { method: "DELETE" });
    expect(deleteWithItems.status).toBe(409);
    const deleteProcessing = await request("/v2/orders/" + orderIds[2], { method: "DELETE" });
    expect(deleteProcessing.status).toBe(409);
  }, 30000);

  it("serves tenant-scoped analytics and reporting endpoints from PostgreSQL", async () => {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const productIdForAnalytics = await createProduct("Analytics product " + suffix, 10);
    const now = Date.now();
    const analyticsOrderIds: number[] = [];

    for (let offset = 0; offset < 7; offset += 1) {
      const order = await admin.query(
        "INSERT INTO orders(tenant_id, customer_id, customer_name, customer_email, status, payment_status) VALUES ($1,$2,'Analytics customer',$3,'delivered','paid') RETURNING id",
        [tenantId, customerId, "customer-" + suffix + "@example.test"],
      );
      const orderId = Number(order.rows[0].id);
      analyticsOrderIds.push(orderId);
      const createdAt = new Date(now - offset * 24 * 60 * 60 * 1000).toISOString();
      await admin.query(
        "INSERT INTO payment_transactions(tenant_id, order_id, reference, amount, provider, status, created_at) VALUES ($1,$2,$3,100,'paystack','success',$4)",
        [tenantId, orderId, "PAY-ANALYTICS-" + suffix + "-" + offset, createdAt],
      );
    }

    await admin.query(
      "INSERT INTO order_items(tenant_id, order_id, product_id, quantity, unit_price) VALUES ($1,$2,$3,2,100)",
      [tenantId, analyticsOrderIds[0], productIdForAnalytics],
    );
    await admin.query(
      "UPDATE products SET quantity=8 WHERE tenant_id=$1 AND id=$2",
      [tenantId, productIdForAnalytics],
    );
    await admin.query(
      "INSERT INTO stock_movements(tenant_id, product_id, product_name, movement_type, quantity_change, reference_type, reference_id, note, created_at) VALUES ($1,$2,$3,'order_reservation',-2,'order',$4,'analytics forecast fixture',NOW())",
      [tenantId, productIdForAnalytics, "Analytics product " + suffix, analyticsOrderIds[0]],
    );

    const dashboard = await request("/v2/analytics/dashboard?low_stock_threshold=5");
    expect(dashboard.status).toBe(200);
    const dashboardBody = await dashboard.json() as {inventory:{product_count:number};customers:{total:number};orders:{by_status:Record<string,number>}};
    const expectedProducts = await admin.query("SELECT COUNT(*)::int AS count FROM products WHERE tenant_id=$1", [tenantId]);
    expect(dashboardBody.inventory.product_count).toBe(Number(expectedProducts.rows[0].count));
    expect(dashboardBody.customers.total).toBeGreaterThanOrEqual(1);
    expect(dashboardBody.orders.by_status.delivered).toBeGreaterThanOrEqual(7);

    const sales = await request("/v2/analytics/sales?period=day&days=30");
    expect(sales.status).toBe(200);
    expect((await sales.json() as {data_points:number;total_revenue:number}).data_points).toBeGreaterThanOrEqual(7);

    const products = await request("/v2/analytics/products/performance?limit=10");
    expect(products.status).toBe(200);
    expect((await products.json() as {products:Array<{product_id:number;units_sold:number}>}).products)
      .toEqual(expect.arrayContaining([expect.objectContaining({product_id:productIdForAnalytics,units_sold:2})]));

    const customers = await request("/v2/analytics/customers/performance?limit=10");
    expect(customers.status).toBe(200);
    const topCustomers = (await customers.json() as {top_customers:Array<{customer_id:number;paid_orders:number}>}).top_customers;
    expect(topCustomers.find(row => row.customer_id === customerId)?.paid_orders).toBeGreaterThanOrEqual(7);

    const categories = await request("/v2/analytics/categories/performance?limit=10");
    expect(categories.status).toBe(200);
    const categoryRows = (await categories.json() as {categories:Array<{category_id:number;units_sold:number}>}).categories;
    expect(categoryRows.find(row => row.category_id === categoryId)?.units_sold).toBeGreaterThanOrEqual(2);

    const recommendations = await request("/v2/analytics/recommendations?low_stock_threshold=5");
    expect(recommendations.status).toBe(200);
    expect(Array.isArray((await recommendations.json() as {recommendations:unknown[]}).recommendations)).toBe(true);

    const depletion = await request("/v2/analytics/inventory/depletion-forecast?history_days=30");
    expect(depletion.status).toBe(200);
    expect((await depletion.json() as {products:Array<{product_id:number;units_sold_in_history:number}>}).products)
      .toEqual(expect.arrayContaining([expect.objectContaining({product_id:productIdForAnalytics,units_sold_in_history:2})]));

    const movements = await request("/v2/analytics/stock-movements?product_id=" + productIdForAnalytics + "&limit=10");
    expect(movements.status).toBe(200);
    expect((await movements.json() as {movements:Array<{product_id:number}>}).movements)
      .toEqual(expect.arrayContaining([expect.objectContaining({product_id:productIdForAnalytics})]));

    const forecast = await request("/v2/analytics/forecast?horizon_days=7&history_days=14");
    expect(forecast.status).toBe(200);
    expect(await forecast.json()).toMatchObject({status:"directional_estimate",active_sales_days:7,horizon_days:7});
  }, 30000);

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


  it("rejects cross-tenant category and customer references on writes", async () => {
    const productResponse = await request("/v2/products", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Cross-tenant category probe",
        quantity: 1,
        price: 100,
        category_id: otherCategoryId,
      }),
    });
    expect(productResponse.status).toBe(404);

    const orderResponse = await request("/v2/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customer_id: otherTenantCustomerId }),
    });
    expect(orderResponse.status).toBe(404);
  });

  it("reconciles a correctly signed Paystack payment against the real order amount", async () => {
    const productId = await createProduct("Verified payment product", 1);
    const orderId = await createOrder();
    const item = await request(`/v2/orders/${orderId}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product_id: productId, quantity: 1 }),
    });
    expect(item.status).toBe(201);

    const reference = "TS-PAY-" + crypto.randomUUID().replaceAll("-", "");
    await admin.query(
      "INSERT INTO payment_transactions(tenant_id, order_id, reference, amount, provider, status) VALUES ($1, $2, $3, 1250.50, 'paystack', 'pending')",
      [tenantId, orderId, reference],
    );

    const body = JSON.stringify({
      event: "charge.success",
      data: { reference, amount: 125050, currency: "NGN", status: "success" },
    });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("integration-paystack-secret"),
      { name: "HMAC", hash: "SHA-512" },
      false,
      ["sign"],
    );
    const signatureBytes = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
    );
    const signature = Array.from(signatureBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const response = await app.request("/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
      body,
    }, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      message: "Payment reconciled",
      requires_refund: false,
    });
    const state = await admin.query(
      "SELECT pt.status AS payment_status, o.payment_status AS order_payment_status FROM payment_transactions pt JOIN orders o ON o.tenant_id=pt.tenant_id AND o.id=pt.order_id WHERE pt.tenant_id=$1 AND pt.reference=$2",
      [tenantId, reference],
    );
    expect(state.rows[0]).toEqual({ payment_status: "success", order_payment_status: "paid" });
  }, 30000);

  it("leaves the order unpaid when a signed payment amount is incorrect", async () => {
    const productId = await createProduct("Mismatched payment product", 1);
    const orderId = await createOrder();
    const item = await request(`/v2/orders/${orderId}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product_id: productId, quantity: 1 }),
    });
    expect(item.status).toBe(201);

    const reference = "TS-MISMATCH-" + crypto.randomUUID().replaceAll("-", "");
    await admin.query(
      "INSERT INTO payment_transactions(tenant_id, order_id, reference, amount, provider, status) VALUES ($1, $2, $3, 1250.50, 'paystack', 'pending')",
      [tenantId, orderId, reference],
    );

    const body = JSON.stringify({
      event: "charge.success",
      data: { reference, amount: 125049, currency: "NGN", status: "success" },
    });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("integration-paystack-secret"),
      { name: "HMAC", hash: "SHA-512" },
      false,
      ["sign"],
    );
    const signatureBytes = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
    );
    const signature = Array.from(signatureBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const response = await app.request("/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
      body,
    }, env);

    expect(response.status).toBe(409);
    const state = await admin.query(
      "SELECT pt.status AS payment_status, o.payment_status AS order_payment_status FROM payment_transactions pt JOIN orders o ON o.tenant_id=pt.tenant_id AND o.id=pt.order_id WHERE pt.tenant_id=$1 AND pt.reference=$2",
      [tenantId, reference],
    );
    expect(state.rows[0]).toEqual({ payment_status: "pending", order_payment_status: "unpaid" });
  }, 30000);

  it("flags a second successful charge on one order for refund handling", async () => {
    const productId = await createProduct("Duplicate charge product", 1);
    const orderId = await createOrder();
    const item = await request(`/v2/orders/${orderId}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product_id: productId, quantity: 1 }),
    });
    expect(item.status).toBe(201);

    const firstReference = "TS-SETTLED-" + crypto.randomUUID().replaceAll("-", "");
    const secondReference = "TS-DUPLICATE-" + crypto.randomUUID().replaceAll("-", "");
    await admin.query(
      "INSERT INTO payment_transactions(tenant_id, order_id, reference, amount, provider, status) VALUES ($1, $2, $3, 1250.50, 'paystack', 'success'), ($1, $2, $4, 1250.50, 'paystack', 'pending')",
      [tenantId, orderId, firstReference, secondReference],
    );
    await admin.query(
      "UPDATE orders SET payment_status='paid' WHERE tenant_id=$1 AND id=$2",
      [tenantId, orderId],
    );

    const body = JSON.stringify({
      event: "charge.success",
      data: { reference: secondReference, amount: 125050, currency: "NGN", status: "success" },
    });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("integration-paystack-secret"),
      { name: "HMAC", hash: "SHA-512" },
      false,
      ["sign"],
    );
    const signatureBytes = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
    );
    const signature = Array.from(signatureBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const response = await app.request("/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
      body,
    }, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      message: "Payment reconciled",
      requires_refund: true,
      reason: "duplicate_successful_payment",
    });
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

  it("serializes payment confirmation against concurrent cancellation and item edits", async () => {
    const productId = await createProduct("Payment-order race product", 5);
    const orderId = await createOrder();
    const add = await request(`/v2/orders/${orderId}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product_id: productId, quantity: 1 }),
    });
    expect(add.status).toBe(201);
    const itemId = (await add.json() as { id: number }).id;

    const reference = "TS-RACE-" + crypto.randomUUID().replaceAll("-", "");
    await admin.query(
      "INSERT INTO payment_transactions(tenant_id, order_id, reference, amount, provider, status) VALUES ($1, $2, $3, 1250.50, 'paystack', 'pending')",
      [tenantId, orderId, reference],
    );

    const body = JSON.stringify({
      event: "charge.success",
      data: { reference, amount: 125050, currency: "NGN", status: "success" },
    });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("integration-paystack-secret"),
      { name: "HMAC", hash: "SHA-512" },
      false,
      ["sign"],
    );
    const signatureBytes = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
    );
    const signature = Array.from(signatureBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

    const [webhook, cancellation, itemEdit] = await Promise.all([
      app.request("/payments/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
        body,
      }, env),
      request(`/v2/orders/${orderId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "cancelled" }),
      }),
      request(`/v2/orders/${orderId}/items/${itemId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quantity: 2 }),
      }),
    ]);

    expect(webhook.status).toBe(200);
    expect(cancellation.status).toBe(409);
    expect(itemEdit.status).toBe(409);

    const state = await admin.query(
      `SELECT o.status, o.payment_status, pt.status AS transaction_status,
              p.quantity, oi.quantity AS item_quantity
       FROM orders o
       JOIN payment_transactions pt ON pt.tenant_id=o.tenant_id AND pt.order_id=o.id
       JOIN order_items oi ON oi.tenant_id=o.tenant_id AND oi.order_id=o.id
       JOIN products p ON p.tenant_id=oi.tenant_id AND p.id=oi.product_id
       WHERE o.tenant_id=$1 AND o.id=$2 AND pt.reference=$3`,
      [tenantId, orderId, reference],
    );
    expect(state.rows).toEqual([{
      status: "pending",
      payment_status: "paid",
      transaction_status: "success",
      quantity: 4,
      item_quantity: 1,
    }]);
  }, 30000);


  it("measures authenticated collection route latency against PostgreSQL", async () => {
    const paths = [
      "/v2/products?pagination=cursor&limit=10",
      "/v2/customers?pagination=cursor&limit=10",
      "/v2/orders?pagination=cursor&limit=10",
      "/v2/stock-movements?pagination=cursor&limit=10",
    ];

    for (const path of paths) {
      const samples: number[] = [];
      for (let index = 0; index < 12; index += 1) {
        const started = performance.now();
        const response = await request(path);
        expect(response.status).toBe(200);
        await response.json();
        samples.push(performance.now() - started);
      }

      const ordered = [...samples].sort((a, b) => a - b);
      const p50 = ordered[Math.floor((ordered.length - 1) * 0.50)];
      const p95 = ordered[Math.ceil(ordered.length * 0.95) - 1];
      console.log(
        `[route-latency] ${path} samples=${samples.length} p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${Math.max(...samples).toFixed(2)}ms`,
      );

      const concurrentStarted = performance.now();
      const concurrent = await Promise.all(
        Array.from({ length: 8 }, () => request(path)),
      );
      const concurrentElapsed = performance.now() - concurrentStarted;
      expect(concurrent.map(response => response.status)).toEqual(Array(8).fill(200));
      for (const response of concurrent) await response.body?.cancel();
      console.log(
        `[route-latency] ${path} concurrency=8 requests=8 batch=${concurrentElapsed.toFixed(2)}ms throughput=${(8 / (concurrentElapsed / 1000)).toFixed(1)}req/s`,
      );
    }
  }, 30000);

  async function createRefreshFixture(label: string): Promise<{ userId: number; token: string; tokenHash: string }> {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const email = `refresh-${label}-${suffix}@example.test`;
    const user = await admin.query(
      "INSERT INTO users(email, password_hash, is_active) VALUES ($1, $2, TRUE) RETURNING id",
      [email, "$argon2id$integration-test-only"],
    );
    const userId = Number(user.rows[0].id);
    await admin.query(
      "INSERT INTO memberships(user_id, tenant_id, role, is_active) VALUES ($1, $2, 'owner', TRUE)",
      [userId, tenantId],
    );
    const token = "integration-refresh-token-" + crypto.randomUUID();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const tokenHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    await admin.query(
      "INSERT INTO refresh_token_sessions(user_id, tenant_id, token_hash, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '30 days')",
      [userId, tenantId, tokenHash],
    );
    return { userId, token, tokenHash };
  }

  it("rotates refresh tokens once and revokes the replacement after confirmed reuse", async () => {
    const fixture = await createRefreshFixture("replay");
    const first = await app.request("/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: fixture.token }),
    }, env);
    expect(first.status).toBe(200);
    const rotated = await first.json() as { refresh_token: string };
    expect(rotated.refresh_token).toBeTruthy();
    expect(rotated.refresh_token).not.toBe(fixture.token);

    const replay = await app.request("/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: fixture.token }),
    }, env);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ detail: "Refresh token reuse detected; sessions revoked" });

    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rotated.refresh_token));
    const rotatedHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const state = await admin.query(
      "SELECT token_hash, revoked_at FROM refresh_token_sessions WHERE user_id=$1 AND tenant_id=$2 AND token_hash IN ($3, $4) ORDER BY token_hash",
      [fixture.userId, tenantId, fixture.tokenHash, rotatedHash],
    );
    expect(state.rows).toHaveLength(2);
    expect(state.rows.every(row => row.revoked_at !== null)).toBe(true);
  }, 30000);

  it("serializes simultaneous refresh attempts and invalidates the resulting session on replay detection", async () => {
    const fixture = await createRefreshFixture("concurrent");
    const makeRequest = () => app.request("/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: fixture.token }),
    }, env);
    const responses = await Promise.all([makeRequest(), makeRequest()]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 401]);

    const state = await admin.query(
      "SELECT revoked_at, replaced_by_hash FROM refresh_token_sessions WHERE user_id=$1 AND tenant_id=$2",
      [fixture.userId, tenantId],
    );
    expect(state.rows).toHaveLength(2);
    expect(state.rows.every(row => row.revoked_at !== null)).toBe(true);
    expect(state.rows.filter(row => row.replaced_by_hash !== null)).toHaveLength(1);
  }, 30000);

  it("does not rotate a refresh token after its business membership is deactivated", async () => {
    const fixture = await createRefreshFixture("inactive");
    await admin.query(
      "UPDATE memberships SET is_active=FALSE WHERE user_id=$1 AND tenant_id=$2",
      [fixture.userId, tenantId],
    );
    const response = await app.request("/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: fixture.token }),
    }, env);
    expect(response.status).toBe(401);
    const state = await admin.query(
      "SELECT revoked_at FROM refresh_token_sessions WHERE user_id=$1 AND tenant_id=$2",
      [fixture.userId, tenantId],
    );
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].revoked_at).not.toBeNull();
  }, 30000);

});
