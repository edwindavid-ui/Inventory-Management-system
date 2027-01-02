import { beforeEach, describe, expect, it, vi } from "vitest";
import { database } from "../src/db";
import { amountToKobo } from "../src/payments";
const dbMock = vi.hoisted(() => vi.fn());
vi.mock("../src/db", () => ({ database: dbMock, createRequestDatabase: dbMock }));
import app from "../src/index";

describe("exact naira-to-kobo conversion", () => {
  it.each([
    ["250000.00", 25000000],
    ["0.01", 1],
    ["0.1", 10],
    ["12.5", 1250],
    [250000, 25000000],
  ])("converts %s without floating-point rounding", (value, expected) => {
    expect(amountToKobo(value)).toBe(expected);
  });

  it.each(["0", "0.00", "-1.00", "1.001", "1e3", "NaN", "Infinity", "90071992547410.00"])(
    "rejects invalid or unsafe amount %s",
    (value) => expect(amountToKobo(value)).toBeNull(),
  );
});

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

describe("Paystack webhook secret rotation", () => {
  it("accepts a signature made with the configured previous webhook secret", async () => {
    const body = JSON.stringify({ event: "charge.failed", data: { reference: "PAY-ROTATE-001" } });
    const signature = await sign(body, "previous-webhook-secret");
    const sqlMock = Object.assign(vi.fn(async () => []), { transaction: vi.fn(async () => []) });
    vi.mocked(database).mockReturnValue(sqlMock as never);
    const rotatedEnv = {
      APP_ENV: "test",
      HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
      PAYSTACK_WEBHOOK_SECRET: "current-webhook-secret",
      PAYSTACK_WEBHOOK_SECRET_PREVIOUS: "previous-webhook-secret",
    } as never;
    const response = await app.request("/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
      body,
    }, rotatedEnv);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ message: "Unknown reference" });
    expect(vi.mocked(database)).toHaveBeenCalled();
  });

  it("rejects a signature that matches neither the current nor previous secret", async () => {
    const body = JSON.stringify({ event: "charge.failed", data: { reference: "PAY-ROTATE-002" } });
    const signature = await sign(body, "retired-webhook-secret");
    const rotatedEnv = {
      APP_ENV: "test",
      HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
      PAYSTACK_WEBHOOK_SECRET: "current-webhook-secret",
      PAYSTACK_WEBHOOK_SECRET_PREVIOUS: "previous-webhook-secret",
    } as never;
    const response = await app.request("/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
      body,
    }, rotatedEnv);
    expect(response.status).toBe(401);
  });
});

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


function mockReconciliationDatabase(options: {
  amountMatches?: boolean;
  paymentStatus?: string;
  orderStatus?: string;
  orderPaymentStatus?: string;
  hasOtherSuccess?: boolean;
  paymentUpdated?: boolean;
  orderUpdated?: boolean;
}) {
  const locked = {
    order_id: 91,
    payment_status: options.paymentStatus ?? "pending",
    amount_matches: options.amountMatches ?? true,
    order_status: options.orderStatus ?? "pending",
    order_payment_status: options.orderPaymentStatus ?? "unpaid",
  };
  const sqlMock = Object.assign(
    vi.fn(async () => [{ payment_id: 17, tenant_id: 42 }]),
    {
      transaction: vi.fn(async (_statements: unknown[]) => [
        [],
        [{ order_id: 91 }],
        [{
          id: 91,
          order_status: locked.order_status,
          order_payment_status: locked.order_payment_status,
        }],
        [{
          id: 17,
          order_id: 91,
          payment_status: locked.payment_status,
          amount_matches: locked.amount_matches,
        }],
        [{ has_other_success: options.hasOtherSuccess ?? false }],
        options.paymentUpdated === false ? [] : [{ id: 17, order_id: 91 }],
        options.orderUpdated === false ? [] : [{ id: 91 }],
      ]),
    },
  );
  vi.mocked(database).mockReturnValue(sqlMock as never);
  return sqlMock;
}

async function signedSuccessWebhook(reference: string, amount = 250000, currency = "NGN") {
  const body = JSON.stringify({
    event: "charge.success",
    data: { reference, amount, currency, status: "success" },
  });
  const signature = await sign(body, "test-webhook-secret");
  return app.request("/payments/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
    body,
  }, env);
}

describe("Paystack database reconciliation", () => {
  beforeEach(() => vi.resetAllMocks());

  it("marks a verified payment and its order paid in one tenant-scoped transaction", async () => {
    const sqlMock = mockReconciliationDatabase({});
    const response = await signedSuccessWebhook("PAY-DB-00001");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      message: "Payment reconciled",
      requires_refund: false,
    });
    expect(sqlMock.transaction).toHaveBeenCalledTimes(1);
    const statements = sqlMock.transaction.mock.calls[0]?.[0] as unknown[];
    expect(statements).toHaveLength(7);
  });

  it("acknowledges a repeated successful notification without requiring a second state change", async () => {
    const sqlMock = mockReconciliationDatabase({
      paymentStatus: "success",
      orderPaymentStatus: "paid",
      paymentUpdated: false,
      orderUpdated: false,
    });
    const response = await signedSuccessWebhook("PAY-DB-00002");
    expect(response.status).toBe(200);
    expect((await response.json() as { requires_refund: boolean }).requires_refund).toBe(false);
    expect(sqlMock.transaction).toHaveBeenCalledTimes(1);
  });

  it("flags a second successful charge on the same order for manual refund", async () => {
    mockReconciliationDatabase({ hasOtherSuccess: true });
    const response = await signedSuccessWebhook("PAY-DB-00003");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      message: "Payment reconciled",
      requires_refund: true,
      reason: "duplicate_successful_payment",
    });
  });

  it("does not mark the order paid when the provider amount differs", async () => {
    const sqlMock = mockReconciliationDatabase({
      amountMatches: false,
      paymentUpdated: false,
      orderUpdated: false,
    });
    const response = await signedSuccessWebhook("PAY-DB-00004");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      detail: "Payment amount or currency mismatch; order remains unpaid",
    });
    expect(sqlMock.transaction).toHaveBeenCalledTimes(1);
  });

  it("flags a verified payment for refund when the order was cancelled", async () => {
    mockReconciliationDatabase({ orderStatus: "cancelled" });
    const response = await signedSuccessWebhook("PAY-DB-00005");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      requires_refund: true,
      reason: "order_cancelled_before_payment_confirmation",
    });
  });
});
