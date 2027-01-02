import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  database: vi.fn(),
  transaction: vi.fn(),
  query: vi.fn(),
}));

vi.mock("../src/db", () => ({ database: mocks.database, createRequestDatabase: mocks.database }));
vi.mock("../src/security", () => ({
  loadActiveIdentity: vi.fn(async () => ({
    userId: 7,
    tenantId: 42,
    role: "owner",
    email: "owner@example.com",
  })),
}));

import app from "../src/index";

async function request(input: string, init: RequestInit = {}, _bindings?: unknown) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer test-token");
  return app.request(input, { ...init, headers }, env);
}

const env = {
  APP_ENV: "test",
  JWT_SECRET_KEY: "test-secret-that-is-long-enough-for-tests",
  HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
  API_RATE_LIMITER: { limit: async () => ({ success: true }) },
} as never;

function setupDatabase(rows: unknown[] = []) {
  mocks.query.mockImplementation(() => ({}));
  mocks.transaction.mockResolvedValue([[], rows]);
  const sql = Object.assign(mocks.query, { transaction: mocks.transaction });
  mocks.database.mockReturnValue(sql);
}

describe("inventory collection pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDatabase([{ id: 1 }]);
  });

  it.each([
    ["negative skip", "?skip=-1"],
    ["fractional skip", "?skip=1.5"],
    ["unsafe skip", "?skip=9007199254740992"],
    ["zero limit", "?limit=0"],
    ["oversized limit", "?limit=101"],
    ["fractional limit", "?limit=2.5"],
    ["non-numeric limit", "?limit=abc"],
  ])("rejects %s rather than silently clamping it", async (_label, query) => {
    const response = await request(`/v2/products${query}`, {}, env);
    expect(response.status).toBe(422);
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it("rejects oversized declared request bodies before database access", async () => {
    const response = await request("/v2/products", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "1048577",
      },
      body: "{}",
    }, env);
    expect(response.status).toBe(413);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Request-ID")).toBeTruthy();
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it("accepts bounded product pagination", async () => {
    const response = await request("/v2/products?skip=20&limit=25", {}, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: 1 }]);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("applies the same strict pagination rules to customers", async () => {
    const response = await request("/v2/customers?skip=-5", {}, env);
    expect(response.status).toBe(422);
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it("uses default pagination for customers", async () => {
    const response = await request("/v2/customers", {}, env);
    expect(response.status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("serves product detail through the tenant-scoped query", async () => {
    setupDatabase([{ id: 9, name: "Monitor", quantity: 4 }]);
    const response = await request("/v2/products/9", {}, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 9, name: "Monitor" });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed product identifiers before querying", async () => {
    const response = await request("/v2/products/not-a-number", {}, env);
    expect(response.status).toBe(422);
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it("updates a product without accepting stock changes", async () => {
    setupDatabase([{ id: 9, name: "Monitor", quantity: 4, price: 200 }]);
    const response = await request("/v2/products/9", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ price: 200 }),
    }, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 9, quantity: 4 });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("rejects attempts to change product stock through product editing", async () => {
    const response = await request("/v2/products/9", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 99 }),
    }, env);
    expect(response.status).toBe(422);
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it("creates products through a tenant-scoped transaction", async () => {
    setupDatabase([{ id: 21, name: "Laptop", quantity: 8, price: 250000, category_id: 2, supplier_id: 3 }]);
    const response = await request("/v2/products", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Laptop", quantity: 8, price: 250000, category_id: 2, supplier_id: 3 }),
    }, env);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ id: 21, quantity: 8 });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("creates suppliers using the active tenant context", async () => {
    setupDatabase([{ id: 3, name: "ABC Supplies", email: "abc@example.com", phone: "08000000000" }]);
    const response = await request("/v2/suppliers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "ABC Supplies", email: "ABC@example.com", phone: "08000000000" }),
    }, env);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ id: 3, email: "abc@example.com" });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("lists suppliers with bounded pagination", async () => {
    setupDatabase([{ id: 3, name: "ABC Supplies" }]);
    const response = await request("/v2/suppliers?skip=0&limit=20", {}, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: 3, name: "ABC Supplies" }]);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("returns customer detail only through the active tenant query", async () => {
    setupDatabase([{ id: 11, full_name: "Test Customer", email: "customer@example.com" }]);
    const response = await request("/v2/customers/11", {}, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 11, full_name: "Test Customer" });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("updates customer contact details within the tenant", async () => {
    setupDatabase([{ id: 11, full_name: "Updated Customer", email: "customer@example.com" }]);
    const response = await request("/v2/customers/11", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ full_name: "Updated Customer" }),
    }, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 11, full_name: "Updated Customer" });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("serves supplier details through the tenant-scoped query", async () => {
    setupDatabase([{ id: 3, name: "ABC Supplies", email: "abc@example.com" }]);
    const response = await request("/v2/suppliers/3", {}, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 3, name: "ABC Supplies" });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("updates supplier contact information within the tenant", async () => {
    setupDatabase([{ id: 3, name: "ABC Supplies", phone: "08011111111" }]);
    const response = await request("/v2/suppliers/3", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "08011111111" }),
    }, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 3, phone: "08011111111" });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("blocks staff from editing products", async () => {
    const { loadActiveIdentity } = await import("../src/security");
    vi.mocked(loadActiveIdentity).mockResolvedValueOnce({
      userId: 7, tenantId: 42, role: "staff", email: "staff@example.com",
    });
    const response = await request("/v2/products/9", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ price: 100 }),
    }, env);
    expect(response.status).toBe(403);
    expect(mocks.database).not.toHaveBeenCalled();
  });
  it("returns a conflict only for a real product uniqueness violation", async () => {
    setupDatabase();
    mocks.transaction.mockRejectedValueOnce(Object.assign(new Error("duplicate"), { code: "23505" }));
    const response = await request("/v2/products", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Laptop", quantity: 8, price: 250000, category_id: 2 }),
    }, env);
    expect(response.status).toBe(409);
  });

  it("does not disguise unexpected product database failures as conflicts", async () => {
    setupDatabase();
    mocks.transaction.mockRejectedValueOnce(Object.assign(new Error("database unavailable"), { code: "08006" }));
    const response = await request("/v2/products", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Laptop", quantity: 8, price: 250000, category_id: 2 }),
    }, env);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ detail: "Internal server error", request_id: expect.any(String) });
  });

});
