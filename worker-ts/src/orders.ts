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

const addItemSchema = z.object({
  product_id: z.number().int().positive(),
  quantity: z.number().int().min(1).max(1000),
});

export async function addOrderItem(c: Ctx) {
  const orderId = Number(c.req.param("orderId"));
  if (!Number.isSafeInteger(orderId) || orderId <= 0) return c.json({ detail: "Invalid order identifier" }, 422);
  const parsed = addItemSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ detail: "A valid product_id and quantity (1–1000) are required" }, 422);
  const { product_id, quantity } = parsed.data;
  try {
    const rows = await tenantRows<any[]>(c, (sql, tenantId) => sql`
      WITH locked_order AS MATERIALIZED (
        SELECT o.id, o.tenant_id, o.status
        FROM orders o
        WHERE o.tenant_id = ${tenantId} AND o.id = ${orderId}
        FOR UPDATE
      ),
      eligible_order AS MATERIALIZED (
        SELECT lo.id, lo.tenant_id
        FROM locked_order lo
        WHERE lo.status = 'pending'
          AND NOT EXISTS (
            SELECT 1 FROM payment_transactions pt
            WHERE pt.tenant_id = lo.tenant_id
              AND pt.order_id = lo.id
              AND pt.status = 'pending'
          )
      ),
      locked_product AS MATERIALIZED (
        SELECT p.id, p.tenant_id, p.name, p.price, p.quantity
        FROM products p
        JOIN eligible_order eo ON eo.tenant_id = p.tenant_id
        WHERE p.id = ${product_id}
        FOR UPDATE
      ),
      changed_product AS (
        UPDATE products p
        SET quantity = p.quantity - ${quantity}
        FROM locked_product lp
        WHERE p.tenant_id = lp.tenant_id
          AND p.id = lp.id
          AND lp.quantity >= ${quantity}
        RETURNING p.id, p.tenant_id, lp.name, lp.price
      ),
      inserted_item AS (
        INSERT INTO order_items (tenant_id, order_id, product_id, quantity, unit_price)
        SELECT eo.tenant_id, eo.id, cp.id, ${quantity}, cp.price
        FROM eligible_order eo CROSS JOIN changed_product cp
        RETURNING id, tenant_id, order_id, product_id, quantity, unit_price
      ),
      recorded_movement AS (
        INSERT INTO stock_movements (
          tenant_id, product_id, product_name, movement_type,
          quantity_change, reference_type, reference_id, note
        )
        SELECT i.tenant_id, i.product_id, cp.name, 'order_reservation',
               -i.quantity, 'order', i.order_id, 'Stock reserved for an order item'
        FROM inserted_item i
        JOIN changed_product cp ON cp.id = i.product_id AND cp.tenant_id = i.tenant_id
        RETURNING id
      )
      SELECT i.id, i.order_id, i.product_id, i.quantity, i.unit_price
      FROM inserted_item i
    `);
    if (!rows[0]) {
      return c.json({ detail: "Order is unavailable, a payment is pending, the product is not in this business, or stock is insufficient" }, 409);
    }
    return c.json(rows[0], 201);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "";
    if (code === "23505") return c.json({ detail: "This product is already in the order" }, 409);
    console.error("Order item reservation failed", error instanceof Error ? error.name : "unknown");
    return c.json({ detail: "Unable to reserve stock for this order item" }, 503);
  }
}
