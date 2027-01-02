import { z } from "zod";
import type { Context } from "hono";
import type { AppVariables, Env } from "./env";
import { database } from "./db";
import { signCursor, verifyCursor } from "./pagination";

type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;
const createOrderSchema = z.object({ customer_id: z.number().int().positive() });
const statusSchema = z.enum(["pending", "processing", "shipped", "delivered", "cancelled"]);

async function tenantRows<T>(c: Ctx, query: (sql: ReturnType<typeof database>, tenantId: number) => any): Promise<T[]> {
  const identity = c.get("identity");
  const sql = c.get("db");
  const results = await sql.transaction([
    sql`SELECT set_config('app.current_tenant_id', ${String(identity.tenantId)}, true)`,
    query(sql, identity.tenantId),
  ]);
  return (results[1] ?? []) as T[];
}

type OrderPage =
  | { mode: "offset"; skip: number; limit: number }
  | { mode: "cursor"; limit: number; token: string | null };

function pagination(c: Ctx, defaultLimit = 10): OrderPage | null {
  const mode = c.req.query("pagination");
  const rawSkip = c.req.query("skip");
  const rawLimit = c.req.query("limit");
  const limit = rawLimit === undefined ? defaultLimit : Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return null;
  if (mode === "cursor") {
    if (rawSkip !== undefined) return null;
    return { mode, limit, token: c.req.query("cursor") ?? null };
  }
  if (mode !== undefined || c.req.query("cursor") !== undefined) return null;
  const skip = rawSkip === undefined ? 0 : Number(rawSkip);
  if (!Number.isSafeInteger(skip) || skip < 0) return null;
  return { mode: "offset", skip, limit };
}

export async function listOrders(c: Ctx) {
  const page = pagination(c);
  if (!page) return c.json({ detail: "Invalid pagination; limit must be between 1 and 100" }, 422);
  const rawStatus = c.req.query("status");
  const status = rawStatus === undefined ? undefined : statusSchema.safeParse(rawStatus.toLowerCase());
  if (status && !status.success) return c.json({ detail: "Invalid order status" }, 422);
  const statusFilter = status?.success ? status.data : null;
  const scope = JSON.stringify({ status: statusFilter });
  if (page.mode === "cursor") {
    let afterId: number | null = null;
    if (page.token !== null) {
      const cursor = await verifyCursor(c.env.JWT_SECRET_KEY, page.token, {
        tenantId: c.get("identity").tenantId, resource: "orders", scope,
      });
      if (!cursor || typeof cursor.p !== "number") {
        return c.json({ detail: "Invalid or expired pagination cursor" }, 422);
      }
      afterId = cursor.p;
    }
    const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
      SELECT id, customer_id, customer_name, customer_email, status, payment_status
      FROM orders
      WHERE tenant_id = ${tenantId}
        AND (${statusFilter}::text IS NULL OR status = ${statusFilter})
        AND (${afterId}::bigint IS NULL OR id < ${afterId})
      ORDER BY id DESC
      LIMIT ${page.limit + 1}
    `);
    const hasMore = rows.length > page.limit;
    const items = hasMore ? rows.slice(0, page.limit) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last
      ? await signCursor(c.env.JWT_SECRET_KEY, {
          v: 1, t: c.get("identity").tenantId, r: "orders", s: scope, p: Number(last.id),
        })
      : null;
    return c.json({ items, next_cursor: nextCursor, has_more: hasMore });
  }
  const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT id, customer_id, customer_name, customer_email, status, payment_status
    FROM orders
    WHERE tenant_id = ${tenantId}
      AND (${statusFilter}::text IS NULL OR status = ${statusFilter})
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
        SELECT o.id, o.tenant_id, o.status, o.payment_status
        FROM orders o
        WHERE o.tenant_id = ${tenantId} AND o.id = ${orderId}
        FOR UPDATE
      ),
      eligible_order AS MATERIALIZED (
        SELECT lo.id, lo.tenant_id
        FROM locked_order lo
        WHERE lo.status = 'pending'
          AND lo.payment_status = 'unpaid'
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

const updateItemSchema = z.object({ quantity: z.number().int().min(1).max(1000) });

export async function updateOrderItem(c: Ctx) {
  if (!["owner", "admin", "manager"].includes(c.get("identity").role)) {
    return c.json({ detail: "Insufficient permissions to modify order items" }, 403);
  }
  const orderId = Number(c.req.param("orderId"));
  const itemId = Number(c.req.param("itemId"));
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || !Number.isSafeInteger(itemId) || itemId <= 0) {
    return c.json({ detail: "Invalid order or item identifier" }, 422);
  }
  const parsed = updateItemSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ detail: "Quantity must be an integer between 1 and 1000" }, 422);
  try {
    const rows = await tenantRows<any[]>(c, (sql, tenantId) => sql`
      WITH locked_order AS MATERIALIZED (
        SELECT o.id, o.tenant_id, o.status, o.payment_status
        FROM orders o
        WHERE o.tenant_id = ${tenantId} AND o.id = ${orderId}
        FOR UPDATE
      ),
      eligible_order AS MATERIALIZED (
        SELECT lo.id, lo.tenant_id
        FROM locked_order lo
        WHERE lo.status = 'pending'
          AND lo.payment_status = 'unpaid'
          AND NOT EXISTS (
            SELECT 1 FROM payment_transactions pt
            WHERE pt.tenant_id = lo.tenant_id AND pt.order_id = lo.id AND pt.status = 'pending'
          )
      ),
      locked_item AS MATERIALIZED (
        SELECT oi.id, oi.tenant_id, oi.order_id, oi.product_id, oi.quantity
        FROM order_items oi
        JOIN eligible_order eo ON eo.tenant_id = oi.tenant_id AND eo.id = oi.order_id
        WHERE oi.id = ${itemId}
        FOR UPDATE
      ),
      locked_product AS MATERIALIZED (
        SELECT p.id, p.tenant_id, p.name, p.quantity
        FROM products p
        JOIN locked_item li ON li.tenant_id = p.tenant_id AND li.product_id = p.id
        FOR UPDATE
      ),
      changed_product AS (
        UPDATE products p
        SET quantity = CASE
          WHEN ${parsed.data.quantity} > li.quantity
            THEN p.quantity - (${parsed.data.quantity} - li.quantity)
          ELSE p.quantity + (li.quantity - ${parsed.data.quantity})
        END
        FROM locked_item li
        JOIN locked_product lp ON lp.tenant_id = li.tenant_id AND lp.id = li.product_id
        WHERE p.tenant_id = li.tenant_id AND p.id = li.product_id
          AND (${parsed.data.quantity} <= li.quantity
            OR lp.quantity >= ${parsed.data.quantity} - li.quantity)
        RETURNING p.id, p.tenant_id, lp.name, li.quantity AS old_quantity
      ),
      changed_item AS (
        UPDATE order_items oi
        SET quantity = ${parsed.data.quantity}
        FROM changed_product cp
        WHERE oi.tenant_id = cp.tenant_id AND oi.order_id = ${orderId}
          AND oi.id = ${itemId} AND oi.product_id = cp.id
        RETURNING oi.id, oi.order_id, oi.product_id, oi.quantity, oi.unit_price,
                  oi.tenant_id
      ),
      recorded_movement AS (
        INSERT INTO stock_movements (
          tenant_id, product_id, product_name, movement_type,
          quantity_change, reference_type, reference_id, note
        )
        SELECT ci.tenant_id, ci.product_id, cp.name, 'order_item_adjustment',
               cp.old_quantity - ci.quantity, 'order', ci.order_id,
               'Stock adjusted after changing an order item quantity'
        FROM changed_item ci
        JOIN changed_product cp ON cp.id = ci.product_id AND cp.tenant_id = ci.tenant_id
        WHERE cp.old_quantity <> ci.quantity
        RETURNING id
      )
      SELECT id, order_id, product_id, quantity, unit_price FROM changed_item
    `);
    if (!rows[0]) return c.json({ detail: "Order or item is unavailable, payment is pending, or stock is insufficient" }, 409);
    return c.json(rows[0]);
  } catch (error) {
    console.error("Order item update failed", error instanceof Error ? error.name : "unknown");
    return c.json({ detail: "Unable to update order item" }, 503);
  }
}

export async function updateOrderStatus(c: Ctx) {
  if (!["owner", "admin", "manager"].includes(c.get("identity").role)) {
    return c.json({ detail: "Insufficient permissions to change order status" }, 403);
  }
  const orderId = Number(c.req.param("orderId"));
  if (!Number.isSafeInteger(orderId) || orderId <= 0) return c.json({ detail: "Invalid order identifier" }, 422);
  const parsed = z.object({ status: statusSchema }).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ detail: "Invalid order status" }, 422);
  const target = parsed.data.status;
  const rows = await tenantRows<any[]>(c, (sql, tenantId) => sql`
    WITH locked_order AS MATERIALIZED (
      SELECT o.id, o.tenant_id, o.status, o.payment_status
      FROM orders o
      WHERE o.tenant_id = ${tenantId} AND o.id = ${orderId}
      FOR UPDATE
    ),
    eligible_order AS MATERIALIZED (
      SELECT lo.*
      FROM locked_order lo
      WHERE
        (lo.status = 'pending' AND ${target} = 'processing'
          AND lo.payment_status = 'paid'
          AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.tenant_id = lo.tenant_id AND oi.order_id = lo.id))
        OR
        (lo.status IN ('pending', 'processing') AND ${target} = 'cancelled'
          AND lo.payment_status <> 'paid'
          AND NOT EXISTS (
            SELECT 1 FROM payment_transactions pt
            WHERE pt.tenant_id = lo.tenant_id AND pt.order_id = lo.id AND pt.status = 'pending'
          ))
        OR (lo.status = 'processing' AND ${target} = 'shipped')
        OR (lo.status = 'shipped' AND ${target} = 'delivered')
    ),
    changed_order AS (
      UPDATE orders o
      SET status = ${target}
      FROM eligible_order eo
      WHERE o.tenant_id = eo.tenant_id AND o.id = eo.id
      RETURNING o.id, o.tenant_id, o.customer_id, o.customer_name,
                o.customer_email, o.status, o.payment_status
    ),
    restored_stock AS (
      UPDATE products p
      SET quantity = p.quantity + oi.quantity
      FROM order_items oi
      JOIN changed_order co ON co.tenant_id = oi.tenant_id AND co.id = oi.order_id
      WHERE ${target} = 'cancelled'
        AND p.tenant_id = oi.tenant_id AND p.id = oi.product_id
      RETURNING p.id, p.tenant_id, p.name, oi.quantity, oi.order_id
    ),
    recorded_movements AS (
      INSERT INTO stock_movements (
        tenant_id, product_id, product_name, movement_type,
        quantity_change, reference_type, reference_id, note
      )
      SELECT tenant_id, id, name, 'order_cancellation', quantity,
             'order', order_id, 'Reserved stock restored after order cancellation'
      FROM restored_stock
      RETURNING id
    )
    SELECT id, customer_id, customer_name, customer_email, status, payment_status
    FROM changed_order
  `);
  if (!rows[0]) return c.json({ detail: "Order not found or transition is not permitted by payment and fulfilment rules" }, 409);
  return c.json(rows[0]);
}


export async function listCustomerOrders(c: Ctx) {
  const customerId = Number(c.req.param("customerId"));
  if (!Number.isSafeInteger(customerId) || customerId <= 0) {
    return c.json({ detail: "Invalid customer identifier" }, 422);
  }
  const page = pagination(c, 10);
  if (!page) return c.json({ detail: "Invalid pagination; limit must be between 1 and 100" }, 422);
  const scope = JSON.stringify({ customer_id: customerId });
  let afterId: number | null = null;
  if (page.mode === "cursor" && page.token !== null) {
    const cursor = await verifyCursor(c.env.JWT_SECRET_KEY, page.token, {
      tenantId: c.get("identity").tenantId,
      resource: "customer_orders",
      scope,
    });
    if (!cursor || typeof cursor.p !== "number") {
      return c.json({ detail: "Invalid or expired pagination cursor" }, 422);
    }
    afterId = cursor.p;
  }

  const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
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
            'quantity', oi.quantity,
            'unit_price', oi.unit_price,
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
    WHERE o.tenant_id = ${tenantId}
      AND o.customer_id = ${customerId}
      AND (${afterId}::bigint IS NULL OR o.id < ${afterId})
    GROUP BY o.id, o.customer_id, o.customer_name, o.customer_email, o.status, o.payment_status
    ORDER BY o.id DESC
    LIMIT ${page.limit + 1}
  `);

  if (page.mode === "offset") {
    const offsetRows = await tenantRows<any>(c, (sql, tenantId) => sql`
      SELECT
        o.id AS order_id, o.customer_id, o.customer_name, o.customer_email,
        o.status, o.payment_status,
        COALESCE(json_agg(json_build_object(
          'product_id', oi.product_id, 'product_name', p.name,
          'quantity', oi.quantity, 'unit_price', oi.unit_price,
          'subtotal', oi.unit_price * oi.quantity
        ) ORDER BY oi.id) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items,
        COALESCE(SUM(oi.unit_price * oi.quantity), 0) AS total_amount
      FROM orders o
      LEFT JOIN order_items oi ON oi.tenant_id=o.tenant_id AND oi.order_id=o.id
      LEFT JOIN products p ON p.tenant_id=oi.tenant_id AND p.id=oi.product_id
      WHERE o.tenant_id=${tenantId} AND o.customer_id=${customerId}
      GROUP BY o.id, o.customer_id, o.customer_name, o.customer_email, o.status, o.payment_status
      ORDER BY o.id DESC LIMIT ${page.limit} OFFSET ${page.skip}
    `);
    const customer = await tenantRows<any>(c, (sql, tenantId) => sql`
      SELECT id FROM customers WHERE tenant_id=${tenantId} AND id=${customerId}
    `);
    if (!customer[0]) return c.json({ detail: "Customer not found" }, 404);
    return c.json(offsetRows);
  }

  const customer = await tenantRows<any>(c, (sql, tenantId) => sql`
    SELECT id FROM customers WHERE tenant_id=${tenantId} AND id=${customerId}
  `);
  if (!customer[0]) return c.json({ detail: "Customer not found" }, 404);

  const hasMore = rows.length > page.limit;
  const items = hasMore ? rows.slice(0, page.limit) : rows;
  const last = items[items.length - 1];
  const nextCursor = hasMore && last
    ? await signCursor(c.env.JWT_SECRET_KEY, {
        v: 1, t: c.get("identity").tenantId, r: "customer_orders", s: scope, p: Number(last.order_id),
      })
    : null;
  return c.json({ items, next_cursor: nextCursor, has_more: hasMore });
}

export async function deleteOrder(c: Ctx) {
  if (![ "owner", "admin", "manager" ].includes(c.get("identity").role)) {
    return c.json({ detail: "Insufficient role permissions" }, 403);
  }
  const orderId = Number(c.req.param("orderId"));
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    return c.json({ detail: "Invalid order identifier" }, 422);
  }
  const rows = await tenantRows<any>(c, (sql, tenantId) => sql`
    WITH target AS MATERIALIZED (
      SELECT id, status FROM orders
      WHERE tenant_id = ${tenantId} AND id = ${orderId}
      FOR UPDATE
    ),
    flags AS (
      SELECT
        EXISTS (SELECT 1 FROM order_items oi WHERE oi.tenant_id = ${tenantId} AND oi.order_id = ${orderId}) AS has_items,
        EXISTS (SELECT 1 FROM payment_transactions pt WHERE pt.tenant_id = ${tenantId} AND pt.order_id = ${orderId}) AS has_payments
    ),
    deleted AS (
      DELETE FROM orders o
      USING target t, flags f
      WHERE o.tenant_id = ${tenantId} AND o.id = t.id
        AND t.status = 'pending' AND NOT f.has_items AND NOT f.has_payments
      RETURNING o.id
    )
    SELECT (SELECT id FROM target) AS target_id,
           (SELECT status FROM target) AS order_status,
           (SELECT id FROM deleted) AS deleted_id,
           flags.has_items, flags.has_payments
    FROM flags
  `);
  const result = rows[0];
  if (!result?.target_id) return c.json({ detail: "Order not found" }, 404);
  if (result.order_status !== "pending") return c.json({ detail: "Cannot delete an order that is not pending" }, 409);
  if (result.has_items) return c.json({ detail: "Cannot delete an order containing items" }, 409);
  if (result.has_payments) return c.json({ detail: "Cannot delete an order with payment history" }, 409);
  return c.json({ message: "Order deleted successfully" });
}
