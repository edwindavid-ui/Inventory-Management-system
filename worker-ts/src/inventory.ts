import { z } from "zod";
import type { Context } from "hono";
import type { AppVariables, Env } from "./env";
import { database } from "./db";
import { signCursor, verifyCursor, type CursorPayload } from "./pagination";

type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;
const productInput = z.object({
  name: z.string().trim().min(2).max(100),
  quantity: z.number().int().min(0),
  price: z.number().positive().finite(),
  category_id: z.number().int().positive(),
  supplier_id: z.number().int().positive().nullable().optional(),
});
const categoryInput = z.object({ name: z.string().trim().min(2).max(100) });
const customerInput = z.object({
  full_name: z.string().trim().min(2).max(100),
  email: z.string().email().max(255).transform(v => v.trim().toLowerCase()),
  phone: z.string().max(20).nullable().optional(),
  address: z.string().max(255).nullable().optional(),
});

async function scoped<T>(c: Ctx, query: (sql: ReturnType<typeof database>, tenantId: number) => any): Promise<T> {
  const identity = c.get("identity");
  const sql = c.get("db");
  // RLS context is set transaction-locally and the actual tenant query runs
  // in that same PostgreSQL transaction. Explicit tenant predicates remain.
  const tenantId = identity.tenantId;
  const results = await sql.transaction([
    sql`SELECT set_config('app.current_tenant_id', ${String(tenantId)}, true)`,
    query(sql, tenantId),
  ]);
  return results[1] as T;
}
function canWrite(c: Ctx): boolean {
  return ["owner", "admin", "manager"].includes(c.get("identity").role);
}
function forbidden(c: Ctx) {
  return c.json({ detail: "Insufficient role permissions" }, 403);
}
function validationError(c: Ctx, message: string) {
  return c.json({ detail: message }, 422);
}

type PageRequest =
  | { mode: "offset"; skip: number; limit: number }
  | { mode: "cursor"; limit: number; token: string | null };

function parsePagination(c: Ctx): PageRequest | null {
  const mode = c.req.query("pagination");
  const rawSkip = c.req.query("skip");
  const rawLimit = c.req.query("limit");
  const limit = rawLimit === undefined ? 50 : Number(rawLimit);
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

async function cursorPage(
  c: Ctx,
  page: PageRequest,
  resource: string,
  scope: string,
  positionKind: "id" | "stock",
): Promise<{ cursor: CursorPayload | null; error: boolean }> {
  if (page.mode !== "cursor" || page.token === null) return { cursor: null, error: false };
  const cursor = await verifyCursor(c.env.JWT_SECRET_KEY, page.token, {
    tenantId: c.get("identity").tenantId,
    resource,
    scope,
  });
  if (!cursor || (positionKind === "id" && typeof cursor.p !== "number") ||
      (positionKind === "stock" && typeof cursor.p !== "object")) return { cursor: null, error: true };
  return { cursor, error: false };
}

async function cursorResponse(
  c: Ctx,
  rows: any[],
  page: PageRequest,
  resource: string,
  scope: string,
): Promise<Response> {
  const hasMore = rows.length > page.limit;
  const items = hasMore ? rows.slice(0, page.limit) : rows;
  let nextCursor: string | null = null;
  if (hasMore && items.length) {
    const last = items[items.length - 1];
    const position = resource === "stock_movements"
      ? { created_at: new Date(last.created_at).toISOString(), id: Number(last.id) }
      : Number(last.id);
    nextCursor = await signCursor(c.env.JWT_SECRET_KEY, {
      v: 1, t: c.get("identity").tenantId, r: resource, s: scope, p: position,
    });
  }
  return c.json({ items, next_cursor: nextCursor, has_more: hasMore });
}

export async function listProducts(c: Ctx) {
  const page = parsePagination(c);
  if (!page) return validationError(c, "Invalid pagination; skip must be non-negative and limit must be between 1 and 100");
  if (page.mode === "cursor") {
    const checked = await cursorPage(c, page, "products", "{}", "id");
    if (checked.error) return validationError(c, "Invalid or expired pagination cursor");
    const afterId = checked.cursor?.p ?? null;
    const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
      SELECT id, name, quantity, price, category_id, supplier_id
      FROM products WHERE tenant_id = ${tenantId}
        AND (${afterId}::bigint IS NULL OR id < ${afterId})
      ORDER BY id DESC LIMIT ${page.limit + 1}
    `);
    return cursorResponse(c, rows, page, "products", "{}");
  }
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    SELECT id, name, quantity, price, category_id, supplier_id
    FROM products WHERE tenant_id = ${tenantId}
    ORDER BY id DESC LIMIT ${page.limit} OFFSET ${page.skip}
  `);
  return c.json(rows);
}

export async function createProduct(c: Ctx) {
  if (!canWrite(c)) return forbidden(c);
  const parsed = productInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationError(c, parsed.error.message);
  const identity = c.get("identity");
  const p = parsed.data;
  try {
    const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
      WITH created AS (
        INSERT INTO products (tenant_id, name, quantity, price, category_id, supplier_id)
        SELECT ${tenantId}, ${p.name}, ${p.quantity}, ${p.price}, ${p.category_id}, ${p.supplier_id ?? null}
        WHERE EXISTS (SELECT 1 FROM categories WHERE tenant_id = ${tenantId} AND id = ${p.category_id})
          AND (${p.supplier_id ?? null}::bigint IS NULL OR EXISTS
            (SELECT 1 FROM suppliers WHERE tenant_id = ${tenantId} AND id = ${p.supplier_id ?? null}))
        RETURNING id, tenant_id, name, quantity, price, category_id, supplier_id
      ),
      opening_movement AS (
        INSERT INTO stock_movements (
          tenant_id, product_id, product_name, movement_type,
          quantity_change, reference_type, reference_id, note
        )
        SELECT tenant_id, id, name, 'opening_stock',
               quantity, 'product', id, 'Initial stock at product creation'
        FROM created
        WHERE quantity > 0
        RETURNING product_id
      )
      SELECT created.id, created.name, created.quantity, created.price,
             created.category_id, created.supplier_id
      FROM created
    `);
    const product = rows[0];
    if (!product) return c.json({ detail: "Category or supplier not found in this business" }, 404);
    return c.json(product, 201);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "";
    if (code === "23505") {
      return c.json({ detail: "A conflicting product record already exists" }, 409);
    }
    if (code === "23503" || code === "23514") {
      return c.json({ detail: "Product references or values violate a database constraint" }, 422);
    }
    console.error("Product create failed", error instanceof Error ? error.name : "unknown");
    throw error;
  }
}

export async function listCategories(c: Ctx) {
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    SELECT id, name FROM categories WHERE tenant_id = ${tenantId} ORDER BY name ASC
  `);
  return c.json(rows);
}
export async function createCategory(c: Ctx) {
  if (!canWrite(c)) return forbidden(c);
  const parsed = categoryInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationError(c, parsed.error.message);
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    INSERT INTO categories (tenant_id, name) VALUES (${tenantId}, ${parsed.data.name})
    ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id, name
  `);
  if (!rows[0]) return c.json({ detail: "Category already exists" }, 409);
  return c.json(rows[0], 201);
}

export async function listCustomers(c: Ctx) {
  const page = parsePagination(c);
  if (!page) return validationError(c, "Invalid pagination; skip must be non-negative and limit must be between 1 and 100");
  if (page.mode === "cursor") {
    const checked = await cursorPage(c, page, "customers", "{}", "id");
    if (checked.error) return validationError(c, "Invalid or expired pagination cursor");
    const afterId = checked.cursor?.p ?? null;
    const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
      SELECT id, full_name, email, phone, address FROM customers
      WHERE tenant_id = ${tenantId} AND (${afterId}::bigint IS NULL OR id < ${afterId})
      ORDER BY id DESC LIMIT ${page.limit + 1}
    `);
    return cursorResponse(c, rows, page, "customers", "{}");
  }
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    SELECT id, full_name, email, phone, address FROM customers
    WHERE tenant_id = ${tenantId} ORDER BY id DESC LIMIT ${page.limit} OFFSET ${page.skip}
  `);
  return c.json(rows);
}
export async function createCustomer(c: Ctx) {
  if (!canWrite(c)) return forbidden(c);
  const parsed = customerInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationError(c, parsed.error.message);
  const p = parsed.data;
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    INSERT INTO customers (tenant_id, full_name, email, phone, address)
    VALUES (${tenantId}, ${p.full_name}, ${p.email}, ${p.phone ?? null}, ${p.address ?? null})
    ON CONFLICT (tenant_id, email) DO NOTHING
    RETURNING id, full_name, email, phone, address
  `);
  if (!rows[0]) return c.json({ detail: "Customer email already exists in this business" }, 409);
  return c.json(rows[0], 201);
}

const stockAdjustmentInput = z.object({
  quantity_change: z.number().int().min(-1000).max(1000).refine(value => value !== 0),
});

export async function adjustStock(c: Ctx) {
  if (!canWrite(c)) return forbidden(c);
  const productId = Number(c.req.param("productId"));
  if (!Number.isSafeInteger(productId) || productId <= 0) return validationError(c, "Invalid product identifier");
  const parsed = stockAdjustmentInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationError(c, "quantity_change must be a non-zero integer between -1000 and 1000");
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    WITH changed AS (
      UPDATE products
      SET quantity = quantity + ${parsed.data.quantity_change}
      WHERE tenant_id = ${tenantId} AND id = ${productId}
        AND quantity + ${parsed.data.quantity_change} >= 0
      RETURNING id, tenant_id, name, quantity
    ),
    movement AS (
      INSERT INTO stock_movements (
        tenant_id, product_id, product_name, movement_type,
        quantity_change, reference_type, reference_id, note
      )
      SELECT tenant_id, id, name, 'manual_adjustment',
             ${parsed.data.quantity_change}, 'product', id,
             'Manual stock adjustment'
      FROM changed
      RETURNING id, tenant_id, product_id, quantity_change, created_at
    )
    SELECT changed.id AS product_id, changed.name, changed.quantity,
           movement.quantity_change, movement.created_at
    FROM changed JOIN movement
      ON movement.tenant_id = changed.tenant_id AND movement.product_id = changed.id
  `);
  if (!rows[0]) return c.json({ detail: "Product not found or adjustment would make stock negative" }, 409);
  return c.json(rows[0]);
}

export async function listStockMovements(c: Ctx) {
  const page = parsePagination(c);
  if (!page) return validationError(c, "Invalid pagination; skip must be non-negative and limit must be between 1 and 100");
  const productRaw = c.req.query("product_id");
  const productId = productRaw === undefined ? null : Number(productRaw);
  if (productRaw !== undefined && (!Number.isSafeInteger(productId) || (productId as number) <= 0)) {
    return validationError(c, "Invalid product_id");
  }
  const scope = JSON.stringify({ product_id: productId });
  if (page.mode === "cursor") {
    const checked = await cursorPage(c, page, "stock_movements", scope, "stock");
    if (checked.error) return validationError(c, "Invalid or expired pagination cursor");
    const position = checked.cursor?.p;
    const afterCreatedAt = typeof position === "object" ? position.created_at : null;
    const afterId = typeof position === "object" ? position.id : null;
    const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
      SELECT id, product_id, product_name, movement_type, quantity_change,
             reference_type, reference_id, note, created_at
      FROM stock_movements
      WHERE tenant_id = ${tenantId}
        AND (${productId}::bigint IS NULL OR product_id = ${productId})
        AND (${afterCreatedAt}::timestamptz IS NULL OR (created_at, id) < (${afterCreatedAt}::timestamptz, ${afterId}::bigint))
      ORDER BY created_at DESC, id DESC
      LIMIT ${page.limit + 1}
    `);
    return cursorResponse(c, rows, page, "stock_movements", scope);
  }
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    SELECT id, product_id, product_name, movement_type, quantity_change,
           reference_type, reference_id, note, created_at
    FROM stock_movements
    WHERE tenant_id = ${tenantId}
      AND (${productId}::bigint IS NULL OR product_id = ${productId})
    ORDER BY created_at DESC, id DESC
    LIMIT ${page.limit} OFFSET ${page.skip}
  `);
  return c.json(rows);
}


const supplierInput = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().email().max(255).transform(v => v.trim().toLowerCase()),
  phone: z.string().trim().min(3).max(30),
  address: z.string().trim().max(255).nullable().optional(),
});
const productUpdateInput = z.object({
  name: productInput.shape.name.optional(),
  price: productInput.shape.price.optional(),
  category_id: productInput.shape.category_id.optional(),
  supplier_id: productInput.shape.supplier_id,
}).refine(value => Object.keys(value).length > 0);
const customerUpdateInput = customerInput.partial().refine(value => Object.keys(value).length > 0);

export async function getProduct(c: Ctx) {
  const productId = Number(c.req.param("productId"));
  if (!Number.isSafeInteger(productId) || productId <= 0) return validationError(c, "Invalid product identifier");
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    SELECT id, name, quantity, price, category_id, supplier_id
    FROM products WHERE tenant_id = ${tenantId} AND id = ${productId}
  `);
  if (!rows[0]) return c.json({ detail: "Product not found" }, 404);
  return c.json(rows[0]);
}

export async function updateProduct(c: Ctx) {
  if (!canWrite(c)) return forbidden(c);
  const productId = Number(c.req.param("productId"));
  if (!Number.isSafeInteger(productId) || productId <= 0) return validationError(c, "Invalid product identifier");
  const parsed = productUpdateInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationError(c, parsed.error.message);
  const p = parsed.data;
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    UPDATE products
    SET name = COALESCE(${p.name ?? null}, name),
        price = COALESCE(${p.price ?? null}, price),
        category_id = CASE WHEN ${p.category_id === undefined} THEN category_id ELSE ${p.category_id ?? null} END,
        supplier_id = CASE WHEN ${p.supplier_id === undefined} THEN supplier_id ELSE ${p.supplier_id ?? null} END
    WHERE tenant_id = ${tenantId} AND id = ${productId}
      AND (${p.category_id ?? null}::bigint IS NULL OR EXISTS (
        SELECT 1 FROM categories c WHERE c.tenant_id = ${tenantId} AND c.id = ${p.category_id ?? null}
      ))
      AND (${p.supplier_id === undefined || p.supplier_id === null} OR EXISTS (
        SELECT 1 FROM suppliers s WHERE s.tenant_id = ${tenantId} AND s.id = ${p.supplier_id ?? null}
      ))
    RETURNING id, name, quantity, price, category_id, supplier_id
  `);
  if (!rows[0]) return c.json({ detail: "Product not found or category/supplier is not in this business" }, 404);
  return c.json(rows[0]);
}

export async function getCustomer(c: Ctx) {
  const customerId = Number(c.req.param("customerId"));
  if (!Number.isSafeInteger(customerId) || customerId <= 0) return validationError(c, "Invalid customer identifier");
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    SELECT id, full_name, email, phone, address
    FROM customers WHERE tenant_id = ${tenantId} AND id = ${customerId}
  `);
  if (!rows[0]) return c.json({ detail: "Customer not found" }, 404);
  return c.json(rows[0]);
}

export async function updateCustomer(c: Ctx) {
  if (!canWrite(c)) return forbidden(c);
  const customerId = Number(c.req.param("customerId"));
  if (!Number.isSafeInteger(customerId) || customerId <= 0) return validationError(c, "Invalid customer identifier");
  const parsed = customerUpdateInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationError(c, parsed.error.message);
  const p = parsed.data;
  try {
    const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
      UPDATE customers
      SET full_name = COALESCE(${p.full_name ?? null}, full_name),
          email = COALESCE(${p.email ?? null}, email),
          phone = CASE WHEN ${p.phone === undefined} THEN phone ELSE ${p.phone ?? null} END,
          address = CASE WHEN ${p.address === undefined} THEN address ELSE ${p.address ?? null} END
      WHERE tenant_id = ${tenantId} AND id = ${customerId}
      RETURNING id, full_name, email, phone, address
    `);
    if (!rows[0]) return c.json({ detail: "Customer not found" }, 404);
    return c.json(rows[0]);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "";
    if (code === "23505") return c.json({ detail: "Customer email already exists in this business" }, 409);
    throw error;
  }
}

export async function listSuppliers(c: Ctx) {
  const page = parsePagination(c);
  if (!page) return validationError(c, "Invalid pagination; skip must be non-negative and limit must be between 1 and 100");
  if (page.mode === "cursor") {
    const checked = await cursorPage(c, page, "suppliers", "{}", "id");
    if (checked.error) return validationError(c, "Invalid or expired pagination cursor");
    const afterId = checked.cursor?.p ?? null;
    const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
      SELECT id, name, email, phone, address FROM suppliers
      WHERE tenant_id = ${tenantId} AND (${afterId}::bigint IS NULL OR id < ${afterId})
      ORDER BY id DESC LIMIT ${page.limit + 1}
    `);
    return cursorResponse(c, rows, page, "suppliers", "{}");
  }
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    SELECT id, name, email, phone, address FROM suppliers
    WHERE tenant_id = ${tenantId} ORDER BY id DESC LIMIT ${page.limit} OFFSET ${page.skip}
  `);
  return c.json(rows);
}

export async function createSupplier(c: Ctx) {
  if (!canWrite(c)) return forbidden(c);
  const parsed = supplierInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationError(c, parsed.error.message);
  const p = parsed.data;
  try {
    const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
      INSERT INTO suppliers (tenant_id, name, email, phone, address)
      VALUES (${tenantId}, ${p.name}, ${p.email}, ${p.phone}, ${p.address ?? null})
      RETURNING id, name, email, phone, address
    `);
    return c.json(rows[0], 201);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "";
    if (code === "23505") return c.json({ detail: "Supplier email already exists in this business" }, 409);
    throw error;
  }
}

export async function getSupplier(c: Ctx) {
  const supplierId = Number(c.req.param("supplierId"));
  if (!Number.isSafeInteger(supplierId) || supplierId <= 0) return validationError(c, "Invalid supplier identifier");
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    SELECT id, name, email, phone, address FROM suppliers
    WHERE tenant_id = ${tenantId} AND id = ${supplierId}
  `);
  if (!rows[0]) return c.json({ detail: "Supplier not found" }, 404);
  return c.json(rows[0]);
}

export async function updateSupplier(c: Ctx) {
  if (!canWrite(c)) return forbidden(c);
  const supplierId = Number(c.req.param("supplierId"));
  if (!Number.isSafeInteger(supplierId) || supplierId <= 0) return validationError(c, "Invalid supplier identifier");
  const parsed = supplierInput.partial().refine(value => Object.keys(value).length > 0)
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationError(c, parsed.error.message);
  const p = parsed.data;
  try {
    const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
      UPDATE suppliers
      SET name = COALESCE(${p.name ?? null}, name),
          email = COALESCE(${p.email ?? null}, email),
          phone = COALESCE(${p.phone ?? null}, phone),
          address = CASE WHEN ${p.address === undefined} THEN address ELSE ${p.address ?? null} END
      WHERE tenant_id = ${tenantId} AND id = ${supplierId}
      RETURNING id, name, email, phone, address
    `);
    if (!rows[0]) return c.json({ detail: "Supplier not found" }, 404);
    return c.json(rows[0]);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "";
    if (code === "23505") return c.json({ detail: "Supplier email already exists in this business" }, 409);
    throw error;
  }
}


export async function deleteProduct(c: Ctx) {
  if (!["owner", "admin"].includes(c.get("identity").role)) return forbidden(c);
  const productId = Number(c.req.param("productId"));
  if (!Number.isSafeInteger(productId) || productId <= 0) return validationError(c, "Invalid product identifier");
  let rows: any[];
  try {
    rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    WITH target AS MATERIALIZED (
      SELECT id FROM products
      WHERE tenant_id = ${tenantId} AND id = ${productId}
      FOR UPDATE
    ),
    flags AS (
      SELECT
        EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.tenant_id = ${tenantId} AND sm.product_id = ${productId}) AS has_movements,
        EXISTS (SELECT 1 FROM order_items oi WHERE oi.tenant_id = ${tenantId} AND oi.product_id = ${productId}) AS has_order_items
    ),
    deleted AS (
      DELETE FROM products p
      USING target t, flags f
      WHERE p.tenant_id = ${tenantId} AND p.id = t.id
        AND NOT f.has_movements AND NOT f.has_order_items
      RETURNING p.id
    )
    SELECT
      (SELECT id FROM target) AS target_id,
      (SELECT id FROM deleted) AS deleted_id,
      flags.has_movements,
      flags.has_order_items
    FROM flags
  `);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "";
    if (code === "23503") return c.json({ detail: "Delete the product image before deleting this product" }, 409);
    throw error;
  }
  const result = rows[0];
  if (!result?.target_id) return c.json({ detail: "Product not found" }, 404);
  if (result.has_movements) return c.json({ detail: "Cannot delete a product with stock movement history" }, 409);
  if (result.has_order_items) return c.json({ detail: "Cannot delete a product that appears in existing orders" }, 409);
  return c.json({ message: "Product deleted successfully" });
}

export async function deleteCategory(c: Ctx) {
  if (!["owner", "admin"].includes(c.get("identity").role)) return forbidden(c);
  const categoryId = Number(c.req.param("categoryId"));
  if (!Number.isSafeInteger(categoryId) || categoryId <= 0) return validationError(c, "Invalid category identifier");
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    WITH target AS MATERIALIZED (
      SELECT id FROM categories
      WHERE tenant_id = ${tenantId} AND id = ${categoryId}
      FOR UPDATE
    ),
    flags AS (
      SELECT EXISTS (
        SELECT 1 FROM products p WHERE p.tenant_id = ${tenantId} AND p.category_id = ${categoryId}
      ) AS has_products
    ),
    deleted AS (
      DELETE FROM categories c
      USING target t, flags f
      WHERE c.tenant_id = ${tenantId} AND c.id = t.id AND NOT f.has_products
      RETURNING c.id
    )
    SELECT (SELECT id FROM target) AS target_id,
           (SELECT id FROM deleted) AS deleted_id,
           flags.has_products
    FROM flags
  `);
  const result = rows[0];
  if (!result?.target_id) return c.json({ detail: "Category not found" }, 404);
  if (result.has_products) return c.json({ detail: "Cannot delete a category that has products assigned to it" }, 409);
  return c.json({ message: "Category deleted successfully" });
}

export async function listProductsByCategory(c: Ctx) {
  const categoryId = Number(c.req.param("categoryId"));
  if (!Number.isSafeInteger(categoryId) || categoryId <= 0) return validationError(c, "Invalid category identifier");
  const page = parsePagination(c);
  if (!page) return validationError(c, "Invalid pagination; skip must be non-negative and limit must be between 1 and 100");
  const scope = JSON.stringify({ category_id: categoryId });
  if (page.mode === "cursor") {
    const checked = await cursorPage(c, page, "category_products", scope, "id");
    if (checked.error) return validationError(c, "Invalid or expired pagination cursor");
    const afterId = checked.cursor?.p ?? null;
    const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
      SELECT id, name, quantity, price, category_id, supplier_id
      FROM products
      WHERE tenant_id = ${tenantId} AND category_id = ${categoryId}
        AND (${afterId}::bigint IS NULL OR id < ${afterId})
      ORDER BY id DESC LIMIT ${page.limit + 1}
    `);
    if (!rows.length && !checked.cursor) {
      const exists = await scoped<any[]>(c, (sql, tenantId) => sql`
        SELECT id FROM categories WHERE tenant_id = ${tenantId} AND id = ${categoryId}
      `);
      if (!exists[0]) return c.json({ detail: "Category not found" }, 404);
    }
    return cursorResponse(c, rows, page, "category_products", scope);
  }
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    SELECT id, name, quantity, price, category_id, supplier_id
    FROM products WHERE tenant_id = ${tenantId} AND category_id = ${categoryId}
    ORDER BY id DESC LIMIT ${page.limit} OFFSET ${page.skip}
  `);
  if (!rows.length) {
    const exists = await scoped<any[]>(c, (sql, tenantId) => sql`
      SELECT id FROM categories WHERE tenant_id = ${tenantId} AND id = ${categoryId}
    `);
    if (!exists[0]) return c.json({ detail: "Category not found" }, 404);
  }
  return c.json(rows);
}

export async function listProductsBySupplier(c: Ctx) {
  const supplierId = Number(c.req.param("supplierId"));
  if (!Number.isSafeInteger(supplierId) || supplierId <= 0) return validationError(c, "Invalid supplier identifier");
  const page = parsePagination(c);
  if (!page) return validationError(c, "Invalid pagination; skip must be non-negative and limit must be between 1 and 100");
  const scope = JSON.stringify({ supplier_id: supplierId });
  if (page.mode === "cursor") {
    const checked = await cursorPage(c, page, "supplier_products", scope, "id");
    if (checked.error) return validationError(c, "Invalid or expired pagination cursor");
    const afterId = checked.cursor?.p ?? null;
    const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
      SELECT id, name, quantity, price, category_id, supplier_id
      FROM products
      WHERE tenant_id = ${tenantId} AND supplier_id = ${supplierId}
        AND (${afterId}::bigint IS NULL OR id < ${afterId})
      ORDER BY id DESC LIMIT ${page.limit + 1}
    `);
    if (!rows.length && !checked.cursor) {
      const exists = await scoped<any[]>(c, (sql, tenantId) => sql`
        SELECT id FROM suppliers WHERE tenant_id = ${tenantId} AND id = ${supplierId}
      `);
      if (!exists[0]) return c.json({ detail: "Supplier not found" }, 404);
    }
    return cursorResponse(c, rows, page, "supplier_products", scope);
  }
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    SELECT id, name, quantity, price, category_id, supplier_id
    FROM products WHERE tenant_id = ${tenantId} AND supplier_id = ${supplierId}
    ORDER BY id DESC LIMIT ${page.limit} OFFSET ${page.skip}
  `);
  if (!rows.length) {
    const exists = await scoped<any[]>(c, (sql, tenantId) => sql`
      SELECT id FROM suppliers WHERE tenant_id = ${tenantId} AND id = ${supplierId}
    `);
    if (!exists[0]) return c.json({ detail: "Supplier not found" }, 404);
  }
  return c.json(rows);
}

export async function deleteSupplier(c: Ctx) {
  if (!["owner", "admin"].includes(c.get("identity").role)) return forbidden(c);
  const supplierId = Number(c.req.param("supplierId"));
  if (!Number.isSafeInteger(supplierId) || supplierId <= 0) return validationError(c, "Invalid supplier identifier");
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    WITH target AS MATERIALIZED (
      SELECT id FROM suppliers
      WHERE tenant_id = ${tenantId} AND id = ${supplierId}
      FOR UPDATE
    ),
    flags AS (
      SELECT EXISTS (
        SELECT 1 FROM products p WHERE p.tenant_id = ${tenantId} AND p.supplier_id = ${supplierId}
      ) AS has_products
    ),
    deleted AS (
      DELETE FROM suppliers s
      USING target t, flags f
      WHERE s.tenant_id = ${tenantId} AND s.id = t.id AND NOT f.has_products
      RETURNING s.id
    )
    SELECT (SELECT id FROM target) AS target_id,
           (SELECT id FROM deleted) AS deleted_id,
           flags.has_products
    FROM flags
  `);
  const result = rows[0];
  if (!result?.target_id) return c.json({ detail: "Supplier not found" }, 404);
  if (result.has_products) return c.json({ detail: "Cannot delete a supplier that has products assigned to it" }, 409);
  return c.json({ message: "Supplier deleted successfully" });
}

export async function deleteCustomer(c: Ctx) {
  if (!["owner", "admin"].includes(c.get("identity").role)) return forbidden(c);
  const customerId = Number(c.req.param("customerId"));
  if (!Number.isSafeInteger(customerId) || customerId <= 0) return validationError(c, "Invalid customer identifier");
  const rows = await scoped<any[]>(c, (sql, tenantId) => sql`
    WITH target AS MATERIALIZED (
      SELECT id FROM customers
      WHERE tenant_id = ${tenantId} AND id = ${customerId}
      FOR UPDATE
    ),
    flags AS (
      SELECT EXISTS (
        SELECT 1 FROM orders o WHERE o.tenant_id = ${tenantId} AND o.customer_id = ${customerId}
      ) AS has_orders
    ),
    deleted AS (
      DELETE FROM customers c
      USING target t, flags f
      WHERE c.tenant_id = ${tenantId} AND c.id = t.id AND NOT f.has_orders
      RETURNING c.id
    )
    SELECT (SELECT id FROM target) AS target_id,
           (SELECT id FROM deleted) AS deleted_id,
           flags.has_orders
    FROM flags
  `);
  const result = rows[0];
  if (!result?.target_id) return c.json({ detail: "Customer not found" }, 404);
  if (result.has_orders) return c.json({ detail: "Cannot delete a customer with existing orders" }, 409);
  return c.json({ message: "Customer deleted successfully" });
}
