import { describe, expect, it } from "vitest";
import app from "../src/index";

const env = {
  APP_ENV: "test",
  HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
  PAYSTACK_WEBHOOK_SECRET: "test-webhook-secret",
} as never;

describe("Paystack route protection", () => {
  it("requires authentication to initialize payment", async () => {
    const response = await app.request("/v2/payments/initialize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ order_id: 1 }),
    }, env);
    expect(response.status).toBe(401);
  });

  it("requires authentication to verify a payment", async () => {
    const response = await app.request("/v2/payments/PAY-123456/verify", {}, env);
    expect(response.status).toBe(401);
  });

  it("rejects a webhook with a missing signature", async () => {
    const response = await app.request("/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "charge.success", data: { reference: "PAY-123456" } }),
    }, env);
    expect(response.status).toBe(401);
  });

  it("rejects a malformed signature before parsing the event", async () => {
    const response = await app.request("/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paystack-signature": "not-a-signature" },
      body: "{}",
    }, env);
    expect(response.status).toBe(401);
  });
});
