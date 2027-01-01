import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  database: vi.fn(),
  transaction: vi.fn(),
  query: vi.fn(),
}));

vi.mock("../src/db", () => ({ database: mocks.database }));
vi.mock("../src/security", () => ({
  loadActiveIdentity: vi.fn(async () => ({
    userId: 7,
    tenantId: 42,
    role: "owner",
    email: "owner@example.com",
  })),
}));

import app from "../src/index";

const env = {
  APP_ENV: "test",
  JWT_SECRET_KEY: "test-secret-that-is-long-enough-for-tests",
  HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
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
    const response = await app.request(`/v2/products${query}`, {}, env);
    expect(response.status).toBe(422);
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it("accepts bounded product pagination", async () => {
    const response = await app.request("/v2/products?skip=20&limit=25", {}, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: 1 }]);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("applies the same strict pagination rules to customers", async () => {
    const response = await app.request("/v2/customers?skip=-5", {}, env);
    expect(response.status).toBe(422);
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it("uses default pagination for customers", async () => {
    const response = await app.request("/v2/customers", {}, env);
    expect(response.status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });
});
