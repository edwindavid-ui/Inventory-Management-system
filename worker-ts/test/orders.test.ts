import { describe, expect, it } from "vitest";
import app from "../src/index";

const testEnv = {
  APP_ENV: "test",
  HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
} as never;

describe("tenant order route protection", () => {
  it("requires a bearer token to list orders", async () => {
    const response = await app.request("/v2/orders", {}, testEnv);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it("requires a bearer token before attempting an order read", async () => {
    const response = await app.request("/v2/orders/1", {}, testEnv);
    expect(response.status).toBe(401);
  });

  it("requires a bearer token before reserving stock for an order item", async () => {
    const response = await app.request("/v2/orders/1/items", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product_id: 1, quantity: 1 }),
    }, testEnv);
    expect(response.status).toBe(401);
  });

  it("requires a bearer token before updating an order item", async () => {
    const response = await app.request("/v2/orders/1/items/1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 2 }),
    }, testEnv);
    expect(response.status).toBe(401);
  });

  it("requires a bearer token before changing order status", async () => {
    const response = await app.request("/v2/orders/1/status", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "cancelled" }),
    }, testEnv);
    expect(response.status).toBe(401);
  });
});
