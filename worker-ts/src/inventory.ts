import { z } from "zod";
import type { Context } from "hono";
import type { AppVariables, Env } from "./env";
import { database } from "./db";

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
  const sql = database(c.env);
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

export async function listProducts(c: Ctx) {
  const skip = Math.max(0, Number(c.req.query("skip") ?? 0));
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 50)));
  if (!Number.isInteger(skip) || !Number.isInteger(limit)) return validationError(c, "Invalid pagination");
  const rows = await scoped(c, (sql, tenantId) => sql`
    SELECT id, name, quantity, price, category_id, supplier_id
    FROM products WHERE tenant_id = ${tenantId}
    ORDER BY id DESC LIMIT ${limit} OFFSET ${skip}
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
    const rows = await scoped(c, (sql, tenantId) => sql.transaction([
      sql`SELECT set_config('app.current_tenant_id', ${String(tenantId)}, true)`,
      sql`INSERT INTO products (tenant_id, name, quantity, price, category_id, supplier_id)
          SELECT ${tenantId}, ${p.name}, ${p.quantity}, ${p.price}, ${p.category_id}, ${p.supplier_id ?? null}
          WHERE EXISTS (SELECT 1 FROM categories WHERE tenant_id = ${tenantId} AND id = ${p.category_id})
            AND (${p.supplier_id ?? null}::bigint IS NULL OR EXISTS
              (SELECT 1 FROM suppliers WHERE tenant_id = ${tenantId} AND id = ${p.supplier_id ?? null}))
          RETURNING id, name, quantity, price, category_id, supplier_id`
    ]));
    const product = rows[1]?.[0];
    if (!product) return c.json({ detail: "Category or supplier not found in this business" }, 404);
    return c.json(product, 201);
  } catch (error) {
    console.error("Product create failed", error instanceof Error ? error.name : "unknown");
    return c.json({ detail: "Unable to create product" }, 409);
  }
}

export async function listCategories(c: Ctx) {
  const rows = await scoped(c, (sql, tenantId) => sql`
    SELECT id, name FROM categories WHERE tenant_id = ${tenantId} ORDER BY name ASC
  `);
  return c.json(rows);
}
export async function createCategory(c: Ctx) {
  if (!canWrite(c)) return forbidden(c);
  const parsed = categoryInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationError(c, parsed.error.message);
  const rows = await scoped(c, (sql, tenantId) => sql`
    INSERT INTO categories (tenant_id, name) VALUES (${tenantId}, ${parsed.data.name})
    ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id, name
  `);
  if (!rows[0]) return c.json({ detail: "Category already exists" }, 409);
  return c.json(rows[0], 201);
}

export async function listCustomers(c: Ctx) {
  const skip = Math.max(0, Number(c.req.query("skip") ?? 0));
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 50)));
  if (!Number.isInteger(skip) || !Number.isInteger(limit)) return validationError(c, "Invalid pagination");
  const rows = await scoped(c, (sql, tenantId) => sql`
    SELECT id, full_name, email, phone, address FROM customers
    WHERE tenant_id = ${tenantId} ORDER BY id DESC LIMIT ${limit} OFFSET ${skip}
  `);
  return c.json(rows);
}
export async function createCustomer(c: Ctx) {
  if (!canWrite(c)) return forbidden(c);
  const parsed = customerInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationError(c, parsed.error.message);
  const p = parsed.data;
  const rows = await scoped(c, (sql, tenantId) => sql`
    INSERT INTO customers (tenant_id, full_name, email, phone, address)
    VALUES (${tenantId}, ${p.full_name}, ${p.email}, ${p.phone ?? null}, ${p.address ?? null})
    ON CONFLICT (tenant_id, email) DO NOTHING
    RETURNING id, full_name, email, phone, address
  `);
  if (!rows[0]) return c.json({ detail: "Customer email already exists in this business" }, 409);
  return c.json(rows[0], 201);
}
