import { describe, expect, it } from "vitest";
import app from "../src/index";

const testEnv = {
  APP_ENV: "test",
  HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
} as never;

describe("tenant stock route protection", () => {
  it("requires a bearer token to view stock movement history", async () => {
    const response = await app.request("/v2/stock-movements", {}, testEnv);
    expect(response.status).toBe(401);
  });

  it("requires a bearer token before changing product stock", async () => {
    const response = await app.request("/v2/products/1/stock", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity_change: 5 }),
    }, testEnv);
    expect(response.status).toBe(401);
  });
});
