import { z } from "zod";
import type { Context } from "hono";
import type { AppVariables, Env } from "./env";
import { database } from "./db";
type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;
const input = z.object({ order_id: z.number().int().positive() });
const base = "https://api.paystack.co";
export const PAYSTACK_CHANNELS = ["card", "bank_transfer", "bank", "ussd", "mobile_money", "qr"] as const;
export function isTerminalPaymentFailure(status: string | undefined): boolean {
 return status === "failed" || status === "abandoned" || status === "reversed";
}
const str = (v: string) => v;
async function scoped<T>(c: Ctx, q: (sql: ReturnType<typeof database>, tenantId: number) => any): Promise<T[]> {
 const id = c.get("identity"); const sql = c.get("db");
 const r = await sql.transaction([sql`SELECT set_config(${str("app.current_tenant_id")}, ${String(id.tenantId)}, true)`, q(sql, id.tenantId)]);
 return (r[1] ?? []) as T[];
}
export function amountToKobo(value: unknown): number | null {
  // PostgreSQL NUMERIC values arrive as decimal strings. Parse the decimal
  // representation directly so large NGN amounts never pass through floats.
  if (typeof value !== "string" && typeof value !== "number") return null;
  const decimal = String(value).trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(decimal);
  if (!match) return null;
  const naira = Number(match[1]);
  const fraction = Number((match[2] ?? "").padEnd(2, "0") || "0");
  if (!Number.isSafeInteger(naira) || naira < 0) return null;
  const result = naira * 100 + fraction;
  return Number.isSafeInteger(result) && result > 0 ? result : null;
}
const kobo = amountToKobo;
type Reconciliation = { status: "success" | "not_found" | "mismatch"; requires_refund?: boolean; reason?: string };

async function reconcileVerifiedPayment(
 env: Env, sql: ReturnType<typeof database>, reference: string, amountKobo: number, currency: string,
): Promise<Reconciliation> {
 if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0 || currency !== "NGN") {
  return { status: "mismatch", reason: "amount_or_currency_mismatch" };
 }
 const foundRows = await sql`SELECT payment_id, tenant_id FROM public.lookup_payment_webhook_reference(${reference})`;
 const found = (foundRows[0] ?? null) as { payment_id: number; tenant_id: number } | null;
 if (!found) return { status: "not_found" };

 // Use one deterministic lock order across order and payment workflows:
 // order first, then payment. Locking both rows through a joined SELECT can
 // leave row-lock acquisition order dependent on PostgreSQL's execution plan.
 const results = await sql.transaction([
  sql`SELECT set_config(${str("app.current_tenant_id")}, ${String(found.tenant_id)}, true)`,
  sql`SELECT order_id
      FROM payment_transactions
      WHERE id = ${found.payment_id} AND tenant_id = ${found.tenant_id}
        AND reference = ${reference} AND provider = ${"paystack"}`,
  sql`SELECT id, status AS order_status, payment_status AS order_payment_status
      FROM orders
      WHERE tenant_id = ${found.tenant_id}
        AND id = (SELECT order_id FROM payment_transactions
                  WHERE id = ${found.payment_id} AND tenant_id = ${found.tenant_id}
                    AND reference = ${reference} AND provider = ${"paystack"})
      FOR UPDATE`,
  sql`SELECT id, order_id, status AS payment_status,
             (amount = (${amountKobo}::numeric / 100)) AS amount_matches
      FROM payment_transactions
      WHERE id = ${found.payment_id} AND tenant_id = ${found.tenant_id}
        AND reference = ${reference} AND provider = ${"paystack"}
      FOR UPDATE`,
  sql`SELECT EXISTS (
        SELECT 1 FROM payment_transactions other
        WHERE other.tenant_id = ${found.tenant_id}
          AND other.order_id = (
            SELECT order_id FROM payment_transactions
            WHERE id = ${found.payment_id} AND tenant_id = ${found.tenant_id}
          )
          AND other.id <> ${found.payment_id}
          AND other.status = ${"success"}
      ) AS has_other_success`,
  sql`UPDATE payment_transactions
      SET status = ${"success"}
      WHERE id = ${found.payment_id} AND tenant_id = ${found.tenant_id}
        AND reference = ${reference} AND provider = ${"paystack"}
        AND amount = (${amountKobo}::numeric / 100)
      RETURNING id, order_id`,
  sql`UPDATE orders
      SET payment_status = ${"paid"}
      WHERE tenant_id = ${found.tenant_id}
        AND id = (
          SELECT order_id FROM payment_transactions
          WHERE id = ${found.payment_id} AND tenant_id = ${found.tenant_id}
        )
        AND EXISTS (
          SELECT 1 FROM payment_transactions
          WHERE id = ${found.payment_id} AND tenant_id = ${found.tenant_id}
            AND status = ${"success"} AND amount = (${amountKobo}::numeric / 100)
        )
      RETURNING id`,
 ]);
 const order = (results[2] ?? [])[0] as {
  id: number; order_status: string; order_payment_status: string;
 } | undefined;
 const locked = (results[3] ?? [])[0] as {
  order_id: number; payment_status: string; amount_matches: boolean;
 } | undefined;
 if (!order || !locked) return { status: "not_found" };
 if (!locked.amount_matches) return { status: "mismatch", reason: "amount_mismatch" };
 const hasOtherSuccess = Boolean((results[4] ?? [])[0]?.has_other_success);
 const paymentUpdated = (results[5] ?? []).length > 0;
 const orderUpdated = (results[6] ?? []).length > 0;
 if (!paymentUpdated && locked.payment_status !== "success") {
  throw new Error("Payment state could not be reconciled");
 }
 if (!orderUpdated && order.order_payment_status !== "paid") {
  throw new Error("Order payment state could not be reconciled");
 }
 const requiresRefund = order.order_status === "cancelled" || hasOtherSuccess;
 return {
  status: "success",
  ...(requiresRefund ? {
   requires_refund: true,
   reason: order.order_status === "cancelled" ? "order_cancelled_before_payment_confirmation" : "duplicate_successful_payment",
  } : {}),
 };
}
export async function initializePayment(c: Ctx) {
 if (!c.env.PAYSTACK_SECRET_KEY) return c.json({ detail: "Paystack is not configured" }, 503);
 const parsed = input.safeParse(await c.req.json().catch(() => null)); if (!parsed.success) return c.json({ detail: "A valid order_id is required" }, 422);
 const id = c.get("identity"); const sql = c.get("db"); const reference = "PAY-" + crypto.randomUUID().replaceAll("-", "");
 try {
  const r = await sql.transaction([
   sql`SELECT set_config(${str("app.current_tenant_id")}, ${String(id.tenantId)}, true)`,
   sql`WITH locked AS MATERIALIZED (SELECT o.id,o.customer_email FROM orders o WHERE o.tenant_id=${id.tenantId} AND o.id=${parsed.data.order_id} AND o.status=${"pending"} AND o.payment_status=${"unpaid"} AND NOT EXISTS (SELECT 1 FROM payment_transactions p WHERE p.tenant_id=o.tenant_id AND p.order_id=o.id AND p.status=${"pending"}) FOR UPDATE), total AS (SELECT l.id,l.customer_email,ROUND(SUM(i.unit_price::numeric*i.quantity),2) amount FROM locked l JOIN order_items i ON i.tenant_id=${id.tenantId} AND i.order_id=l.id GROUP BY l.id,l.customer_email HAVING SUM(i.unit_price::numeric*i.quantity)>0), ins AS (INSERT INTO payment_transactions(tenant_id,order_id,reference,amount,provider,status) SELECT ${id.tenantId},id,${reference},amount,${"paystack"},${"pending"} FROM total RETURNING id,order_id,amount) SELECT ins.id,ins.amount,total.customer_email FROM ins JOIN total ON total.id=ins.order_id`
  ]);
  const p = (r[1] ?? [])[0] as { id: number; amount: string; customer_email: string } | undefined;
  if (!p) return c.json({ detail: "Order is unavailable, paid, has a pending payment, or has no items" }, 409);
  const amount = kobo(p.amount); if (amount === null) return c.json({ detail: "Invalid order total" }, 409);
  let response: Response; try { response = await fetch(base + "/transaction/initialize", { method: "POST", headers: { Authorization: "Bearer " + c.env.PAYSTACK_SECRET_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ email: p.customer_email, amount, reference, currency: "NGN", channels: [...PAYSTACK_CHANNELS] }), signal: AbortSignal.timeout(12000) }); } catch { return c.json({ detail: "Paystack timed out; payment remains pending for reconciliation", reference }, 504); }
  if (!response.ok) { if (response.status >= 400 && response.status < 500) await scoped(c, (q, t) => q`UPDATE payment_transactions SET status=${"failed"} WHERE tenant_id=${t} AND id=${p.id} AND status=${"pending"}`); return c.json({ detail: "Paystack initialization failed", reference }, 502); }
  const payload = await response.json().catch(() => null) as { status?: boolean; data?: { reference?: string; authorization_url?: string; access_code?: string } } | null;
  if (!payload?.status || payload.data?.reference !== reference || !payload.data.authorization_url || !payload.data.access_code) return c.json({ detail: "Incomplete Paystack response; payment remains pending", reference }, 502);
  return c.json({ authorization_url: payload.data.authorization_url, access_code: payload.data.access_code, reference, amount: p.amount, currency: "NGN" }, 201);
 } catch (e) {
  const code = typeof e === "object" && e !== null && "code" in e
   ? String((e as { code?: unknown }).code) : "";
  if (code === "23505") return c.json({ detail: "A payment attempt is already pending for this order" }, 409);
  console.error("Payment initialization failed", e instanceof Error ? e.name : "unknown");
  return c.json({ detail: "Unable to initialize payment" }, 503);
 }
}
export async function verifyPayment(c: Ctx) {
 const paystackSecret = c.env.PAYSTACK_SECRET_KEY; if (!paystackSecret) return c.json({ detail: "Paystack is not configured" }, 503);
 const reference = c.req.param("reference") ?? ""; if (!/^[A-Za-z0-9_-]{5,100}$/.test(reference)) return c.json({ detail: "Invalid reference" }, 422);
 const own = await scoped<{ id: number; status: string }>(c, (q,t) => q`SELECT id,status FROM payment_transactions WHERE tenant_id=${t} AND reference=${reference} AND provider=${"paystack"} LIMIT 1`);
 if (!own[0]) return c.json({ detail: "Payment not found" }, 404);
 if (own[0].status === "success") return c.json({ reference, status: "success" });
 let response: Response; try { response = await fetch(base + "/transaction/verify/" + encodeURIComponent(reference), { headers: { Authorization: "Bearer " + paystackSecret }, signal: AbortSignal.timeout(10000) }); } catch { return c.json({ detail: "Unable to contact Paystack" }, 502); }
 if (!response.ok) return c.json({ detail: "Paystack verification failed" }, 502);
 const result = await response.json().catch(() => null) as { status?: boolean; data?: { reference?: string; status?: string; amount?: number; currency?: string } } | null;
 const providerData = result?.data; if (!result?.status || !providerData || providerData.reference !== reference) return c.json({ detail: "Invalid Paystack verification response" }, 502);
 if (providerData.status !== "success") {
  const status = providerData.status ?? "pending";
  if (isTerminalPaymentFailure(providerData.status)) {
   // Failed or abandoned attempts must stop blocking a fresh checkout. Never release
   // an already successful payment, and keep ongoing bank transfers pending.
   await scoped(c, (q, tenantId) => q`
    UPDATE payment_transactions SET status = ${"failed"}
    WHERE tenant_id = ${tenantId} AND reference = ${reference}
      AND provider = ${"paystack"} AND status = ${"pending"}
   `);
  }
  return c.json({ reference, status });
 }
 if (typeof providerData.amount !== "number" || typeof providerData.currency !== "string") return c.json({ detail: "Paystack verification omitted amount or currency" }, 502);
 try {
  const reconciled = await reconcileVerifiedPayment(c.env, c.get("db"), reference, providerData.amount, providerData.currency);
  if (reconciled.status === "not_found") return c.json({ detail: "Payment not found" }, 404);
  if (reconciled.status === "mismatch") return c.json({ detail: "Verified payment amount or currency does not match the recorded transaction" }, 409);
  return c.json({ reference, status: "success", requires_refund: reconciled.requires_refund ?? false, ...(reconciled.reason ? { reason: reconciled.reason } : {}) });
 } catch (e) { console.error("Payment reconciliation failed", e instanceof Error ? e.name : "unknown"); return c.json({ detail: "Payment verified by provider but database reconciliation failed; retry verification" }, 503); }
}
async function hmacSha512(secret: string, message: Uint8Array): Promise<Uint8Array> {
 const key = await crypto.subtle.importKey(
  "raw", new TextEncoder().encode(secret),
  { name: "HMAC", hash: "SHA-512" }, false, ["sign"],
 );
 const data = new ArrayBuffer(message.byteLength);
 new Uint8Array(data).set(message);
 return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
 if (left.length !== right.length) return false;
 let difference = 0;
 for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
 return difference === 0;
}

async function verifyPaystackSigningSecret(
 rawBody: Uint8Array, header: string, secrets: string[], nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
 let timestamp: number | undefined;
 const signatures: string[] = [];
 for (const part of header.split(",")) {
  const separator = part.indexOf("=");
  if (separator < 1) continue;
  const name = part.slice(0, separator).trim();
  const value = part.slice(separator + 1).trim();
  if (name === "t") {
   if (timestamp !== undefined || !/^[0-9]+$/.test(value)) return false;
   timestamp = Number(value);
  } else if (name === "v1") {
   const colon = value.indexOf(":");
   if (colon > 0) {
    const keyId = value.slice(0, colon);
    const signature = value.slice(colon + 1);
    if (/^whk_[A-Za-z0-9_-]+$/.test(keyId) && /^[a-f0-9]{128}$/.test(signature)) signatures.push(signature);
   }
  }
 }
 if (timestamp === undefined || !Number.isSafeInteger(timestamp) ||
     Math.abs(nowSeconds - timestamp) > 300 || signatures.length === 0) return false;
 const prefix = new TextEncoder().encode(`${timestamp}.`);
 const message = new Uint8Array(prefix.length + rawBody.length);
 message.set(prefix); message.set(rawBody, prefix.length);
 let matched = 0;
 for (const secret of secrets) {
  const expected = await hmacSha512(secret, message);
  const expectedHex = Array.from(expected, byte => byte.toString(16).padStart(2, "0")).join("");
  for (const signature of signatures) {
   // Compare decoded fixed-length bytes, without early exit on matching bytes.
   const supplied = new Uint8Array(signature.match(/.{2}/g)!.map(byte => Number.parseInt(byte, 16)));
   matched |= Number(constantTimeEqual(expected, supplied));
  }
 }
 return matched === 1;
}

async function verifyLegacyPaystackSignature(rawBody: Uint8Array, signature: string, secret: string): Promise<boolean> {
 if (!/^[a-f0-9]{128}$/i.test(signature)) return false;
 const supplied = new Uint8Array(signature.match(/.{2}/g)!.map(byte => Number.parseInt(byte, 16)));
 return constantTimeEqual(await hmacSha512(secret, rawBody), supplied);
}

export async function paystackWebhook(c: Context<{ Bindings: Env; Variables: AppVariables }>) {
 const signingSecrets = [c.env.PAYSTACK_WEBHOOK_SECRET, c.env.PAYSTACK_WEBHOOK_SECRET_PREVIOUS]
  .filter((value): value is string => typeof value === "string" && value.length > 0);
 const legacySecret = c.env.PAYSTACK_SECRET_KEY;
 if (signingSecrets.length === 0 && !legacySecret) return c.json({ detail: "Webhook is not configured" }, 503);
 const rawBody = new Uint8Array(await c.req.arrayBuffer());
 const signingHeader = c.req.header("paystack-signature");
 const legacyHeader = c.req.header("x-paystack-signature") ?? "";
 let verified = false;
 if (signingHeader) {
  // Never downgrade to the deprecated header when a new-format header is present but invalid.
  verified = await verifyPaystackSigningSecret(rawBody, signingHeader, signingSecrets);
 } else if (legacySecret && legacyHeader) {
  verified = await verifyLegacyPaystackSignature(rawBody, legacyHeader, legacySecret);
 }
 if (!verified) return c.json({ detail: "Invalid webhook signature" }, 401);
 let event: unknown; try { event = JSON.parse(new TextDecoder().decode(rawBody)); } catch { return c.json({ detail: "Invalid JSON" }, 400); }
 const parsed = z.object({
  event: z.string(),
  data: z.object({
   reference: z.string().min(5).max(100),
   amount: z.number().int().positive().optional(),
   currency: z.string().length(3).optional(),
   status: z.string().optional(),
  }),
 }).safeParse(event);
 if (!parsed.success || !["charge.success","charge.failed"].includes(parsed.data.event)) return c.json({ message: "Event ignored" });
 const data = parsed.data.data;
 if (parsed.data.event === "charge.failed") {
  const sql = c.get("db");
  const foundRows = await sql`SELECT payment_id,tenant_id FROM public.lookup_payment_webhook_reference(${data.reference})`;
  const found = (foundRows[0] ?? null) as { payment_id: number; tenant_id: number } | null;
  if (!found) return c.json({ message: "Unknown reference" }, 404);
  await sql.transaction([
   sql`SELECT set_config(${str("app.current_tenant_id")}, ${String(found.tenant_id)}, true)`,
   sql`UPDATE payment_transactions SET status=${"failed"} WHERE tenant_id=${found.tenant_id} AND id=${found.payment_id} AND status=${"pending"}`,
  ]);
  return c.json({ message: "Failed payment recorded" });
 }
 if (typeof data.amount !== "number" || typeof data.currency !== "string" || data.status !== "success") {
  return c.json({ detail: "Successful payment event is missing verified amount, currency, or status" }, 400);
 }
 try {
  const reconciled = await reconcileVerifiedPayment(c.env, c.get("db"), data.reference, data.amount, data.currency);
  if (reconciled.status === "not_found") return c.json({ message: "Unknown reference" }, 404);
  if (reconciled.status === "mismatch") return c.json({ detail: "Payment amount or currency mismatch; order remains unpaid" }, 409);
  return c.json({ message: "Payment reconciled", requires_refund: reconciled.requires_refund ?? false, ...(reconciled.reason ? { reason: reconciled.reason } : {}) });
 } catch (e) { console.error("Webhook reconciliation failed", e instanceof Error ? e.name : "unknown"); return c.json({ detail: "Reconciliation failed; provider may retry webhook" }, 503); }
}

export async function listPayments(c: Ctx) {
  const rawSkip = c.req.query("skip");
  const rawLimit = c.req.query("limit");
  const skip = rawSkip === undefined ? 0 : Number(rawSkip);
  const limit = rawLimit === undefined ? 10 : Number(rawLimit);
  if (!Number.isSafeInteger(skip) || skip < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return c.json({ detail: "Invalid pagination; skip must be non-negative and limit must be between 1 and 100" }, 422);
  }
  const rows = await scoped<any>(c, (sql, tenantId) => sql`
    SELECT id, order_id, reference, amount, provider, status, created_at
    FROM payment_transactions
    WHERE tenant_id = ${tenantId}
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit} OFFSET ${skip}
  `);
  return c.json(rows);
}

export async function getPayment(c: Ctx) {
  const transactionId = Number(c.req.param("transactionId"));
  if (!Number.isSafeInteger(transactionId) || transactionId <= 0) {
    return c.json({ detail: "Invalid payment transaction identifier" }, 422);
  }
  const rows = await scoped<any>(c, (sql, tenantId) => sql`
    SELECT id, order_id, reference, amount, provider, status, created_at
    FROM payment_transactions
    WHERE tenant_id = ${tenantId} AND id = ${transactionId}
    LIMIT 1
  `);
  if (!rows[0]) return c.json({ detail: "Payment transaction not found" }, 404);
  return c.json(rows[0]);
}
