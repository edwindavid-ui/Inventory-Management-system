import { z } from "zod";
import type { Context } from "hono";
import type { AppVariables, Env } from "./env";
import { database } from "./db";

type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;
const createOrderSchema = z.object({ customer_id: z.number().int().positive() });
const statusSchema = z.enum(["pending", "processing", "shipped", "delivered", "cancelled"]);

async function tenantRows<T>(c: Ctx, query: (sql: ReturnType<typeof database>, tenantId: number) => any): Promise<T[]> {
  const identity = c.get("identity");
  const sql = database(c.env);
  const results = await sql.transaction([
    sql`SELECT set_config('app.current_tenant_id', ${String(identity.tenantId)}, true)`,
    query(sql, identity.tenantId),
  ]);
  return (results[1] ?? []) as T[];
}

function pagination(c: Ctx, defaultLimit = 10): { skip: number; limit: number } | null {
  const rawSkip = c.req.query("skip");
  const rawLimit = c.req.query("limit");
  const skip = rawSkip === undefined ? 0 : Number(rawSkip);
  const limit = rawLimit === undefined ? defaultLimit : Number(rawLimit);
  if (!Number.isSafeInteger(skip) || skip < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return null;
  return { skip, limit };
}

export async function listOrders(c: Ctx) {
  const page = pagination(c);
  if (!page) return c.json({ detail: "Invalid pagination; limit must be between 1 and 100" }, 422);
  const rawStatus = c.req.query("status");
  const status = rawStatus === undefined ? undefined : statusSchema.safeParse(rawStatus.toLowerCase());
  if (status && !status.success) return c.json({ detail: "Invalid order status" }, 422);
  const rows = await tenantRows<any[]>(c, (sql, tenantId) => sql`
    SELECT id, customer_id, customer_name, customer_email, status, payment_status
    FROM orders
    WHERE tenant_id = ${tenantId}
      AND (${status?.success ? status.data : null}::text IS NULL OR status = ${status?.success ? status.data : null})
    ORDER BY id DESC
    LIMIT ${page.limit} OFFSET ${page.skip}
  `);
  return c.json(rows);
}

export async function createOrder(c: Ctx) {
  const parsed = createOrderSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ detail: "A valid customer_id is required" }, 422);
  const rows = await tenantRows<any[]>(c, (sql, tenantId) => sql`
    WITH customer AS (
      SELECT id, full_name, email
      FROM customers
      WHERE tenant_id = ${tenantId} AND id = ${parsed.data.customer_id}
    ),
    created AS (
      INSERT INTO orders (tenant_id, customer_id, customer_name, customer_email, status, payment_status)
      SELECT ${tenantId}, id, full_name, email, 'pending', 'unpaid'
      FROM customer
      RETURNING id, tenant_id, customer_id, customer_name, customer_email, status, payment_status
    )
    SELECT id, customer_id, customer_name, customer_email, status, payment_status
    FROM created
  `);
  if (!rows[0]) return c.json({ detail: "Customer not found in this business" }, 404);
  return c.json(rows[0], 201);
}

export async function getOrder(c: Ctx) {
  const orderId = Number(c.req.param("orderId"));
  if (!Number.isSafeInteger(orderId) || orderId <= 0) return c.json({ detail: "Invalid order identifier" }, 422);
  const rows = await tenantRows<any[]>(c, (sql, tenantId) => sql`
    SELECT
      o.id AS order_id,
      o.customer_id,
      o.customer_name,
      o.customer_email,
      o.status,
      o.payment_status,
      COALESCE(
        json_agg(
          json_build_object(
            'product_id', oi.product_id,
            'product_name', p.name,
            'unit_price', oi.unit_price,
            'quantity', oi.quantity,
            'subtotal', oi.unit_price * oi.quantity
          ) ORDER BY oi.id
        ) FILTER (WHERE oi.id IS NOT NULL),
        '[]'::json
      ) AS items,
      COALESCE(SUM(oi.unit_price * oi.quantity), 0) AS total_amount
    FROM orders o
    LEFT JOIN order_items oi
      ON oi.tenant_id = o.tenant_id AND oi.order_id = o.id
    LEFT JOIN products p
      ON p.tenant_id = oi.tenant_id AND p.id = oi.product_id
    WHERE o.tenant_id = ${tenantId} AND o.id = ${orderId}
    GROUP BY o.id, o.customer_id, o.customer_name, o.customer_email, o.status, o.payment_status
  `);
  if (!rows[0]) return c.json({ detail: "Order not found" }, 404);
  return c.json(rows[0]);
}
