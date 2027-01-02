import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  database: vi.fn(),
  transaction: vi.fn(),
  query: vi.fn(),
}));

vi.mock("../src/db", () => ({ database: mocks.database, createRequestDatabase: mocks.database }));
vi.mock("../src/security", () => ({
  loadActiveIdentity: vi.fn(async () => ({
    userId: 7, tenantId: 42, role: "owner", email: "owner@example.com",
  })),
}));

import app from "../src/index";
import { createPresignedB2Url } from "../src/storage";

const env = {
  APP_ENV: "test",
  JWT_SECRET_KEY: "test-secret-that-is-long-enough-for-tests",
  HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
  API_RATE_LIMITER: { limit: async () => ({ success: true }) },
};

describe("Backblaze B2 product image routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.query.mockImplementation(() => ({}));
    mocks.transaction.mockResolvedValue([[], []]);
    mocks.database.mockReturnValue(Object.assign(mocks.query, { transaction: mocks.transaction }));
  });

  it("fails closed when B2 is not configured instead of falling back to public storage", async () => {
    const response = await app.request("/v2/products/12/image/upload-url", {
      method: "POST",
      headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ content_type: "image/png", file_size: 1024 }),
    }, env as never);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ detail: "Product image storage is not configured yet" });
    expect(mocks.database).not.toHaveBeenCalled();
  });

  it("rejects invalid product identifiers before storage or database access", async () => {
    const response = await app.request("/v2/products/nope/image/upload-url", {
      method: "POST",
      headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ content_type: "image/png", file_size: 1024 }),
    }, { ...env, B2_ENDPOINT: "https://s3.us-west-004.backblazeb2.com", B2_REGION: "us-west-004", B2_BUCKET: "iskora-product-media", B2_KEY_ID: "key-id", B2_APPLICATION_KEY: "secret" } as never);
    expect(response.status).toBe(422);
    expect(mocks.database).not.toHaveBeenCalled();
  });
});

describe("Backblaze storage feature gate", () => {
  it("reports disabled without exposing configuration details when B2 is absent", async () => {
    const response = await app.request("/v2/storage/status", {
      headers: { Authorization: "Bearer test-token" },
    }, env as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ product_images_enabled: false });
  });

  it("reports enabled only when the complete regional bucket configuration is valid", async () => {
    const response = await app.request("/v2/storage/status", {
      headers: { Authorization: "Bearer test-token" },
    }, {
      ...env,
      B2_ENDPOINT: "https://s3.us-west-004.backblazeb2.com",
      B2_REGION: "us-west-004",
      B2_BUCKET: "iskora-product-media",
      B2_KEY_ID: "example-key-id",
      B2_APPLICATION_KEY: "example-secret-value",
    } as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ product_images_enabled: true });
  });
});

describe("Backblaze S3-compatible signing", () => {
  it("creates short-lived SigV4 URLs without exposing application credentials", async () => {
    const configured = {
      ...env,
      B2_ENDPOINT: "https://s3.us-west-004.backblazeb2.com",
      B2_REGION: "us-west-004",
      B2_BUCKET: "iskora-product-media",
      B2_KEY_ID: "example-key-id",
      B2_APPLICATION_KEY: "example-secret-value",
    } as never;
    const signed = new URL(await createPresignedB2Url(
      configured,
      "PUT",
      "tenants/42/products/12/image.webp",
      "image/webp",
    ));
    expect(signed.hostname).toBe("s3.us-west-004.backblazeb2.com");
    expect(signed.pathname).toBe("/iskora-product-media/tenants/42/products/12/image.webp");
    expect(signed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(signed.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(signed.searchParams.get("X-Amz-SignedHeaders")).toBe("content-type;host");
    expect(signed.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);
    expect(signed.toString()).not.toContain("example-secret-value");
  });
});
