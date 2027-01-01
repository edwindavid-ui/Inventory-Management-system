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

async function sign(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-512" }, false, ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
  );
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("Paystack webhook reconciliation guards", () => {
  it("rejects a signed success event with a non-NGN currency before database access", async () => {
    const body = JSON.stringify({
      event: "charge.success",
      data: { reference: "PAY-123456", amount: 25000000, currency: "USD", status: "success" },
    });
    const signature = await sign(body, "test-webhook-secret");
    const response = await app.request("/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
      body,
    }, env);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      detail: "Payment amount or currency mismatch; order remains unpaid",
    });
  });

  it("rejects a signed success event missing amount and currency", async () => {
    const body = JSON.stringify({
      event: "charge.success",
      data: { reference: "PAY-123456", status: "success" },
    });
    const signature = await sign(body, "test-webhook-secret");
    const response = await app.request("/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
      body,
    }, env);
    expect(response.status).toBe(400);
  });
});
