import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppVariables, Env } from "./env";
import { database } from "./db";
import { hashPassword } from "./auth";

type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;
const members = new Hono<{ Bindings: Env; Variables: AppVariables }>();

async function tenantRows<T>(sql: ReturnType<typeof database>, tenantId: number, statement: any): Promise<T[]> {
  const results = await sql.transaction([
    sql`SELECT set_config('app.current_tenant_id', ${String(tenantId)}, true)`,
    statement,
  ]);
  return (results[1] ?? []) as T[];
}
const createSchema = z.object({
  email: z.string().trim().email().max(255).transform(v => v.toLowerCase()),
  role: z.enum(["admin", "manager", "staff"]).default("staff"),
  password: z.string().min(12).max(128).optional(),
});
const roleSchema = z.object({ role: z.enum(["admin", "manager", "staff"]) });

function canManage(role: string): boolean {
  return role === "owner" || role === "admin";
}
function denied(c: Ctx) {
  return c.json({ detail: "Only business owners and admins can manage members" }, 403);
}

members.get("/members", async (c) => {
  const actor = c.get("identity");
  if (!canManage(actor.role)) return denied(c);
  const sql = database(c.env);
  const rows = await tenantRows(sql, actor.tenantId, sql`
    SELECT m.id AS membership_id, m.user_id, u.email, m.role, m.is_active, m.created_at
    FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.tenant_id = ${actor.tenantId}
    ORDER BY m.created_at ASC, m.id ASC
  `);
  return c.json(rows);
});

members.post("/members", async (c) => {
  const actor = c.get("identity");
  if (!canManage(actor.role)) return denied(c);
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ detail: "Invalid member details" }, 422);
  const p = parsed.data;
  if (actor.role === "admin" && p.role === "admin") {
    return c.json({ detail: "Only the business owner can appoint another admin" }, 403);
  }
  const sql = database(c.env);
  try {
    const existing = await tenantRows(sql, actor.tenantId, sql`SELECT id, is_active FROM users WHERE email = ${p.email} LIMIT 1`);
    const existingUser = existing[0] as { id: number; is_active: boolean } | undefined;
    if (existingUser && !existingUser.is_active) {
      return c.json({ detail: "This account is inactive and cannot be added to a business" }, 403);
    }
    if (existingUser && p.password) {
      return c.json({ detail: "This email already has an account; omit the password to add its membership" }, 409);
    }
    if (!existingUser && !p.password) {
      return c.json({ detail: "A password is required when creating a new user" }, 400);
    }
    let rows;
    if (existingUser) {
      rows = await tenantRows(sql, actor.tenantId, sql`
        INSERT INTO memberships (user_id, tenant_id, role, is_active)
        SELECT id, ${actor.tenantId}, ${p.role}, TRUE
        FROM users WHERE id = ${existingUser.id} AND is_active = TRUE
        RETURNING id AS membership_id, user_id, role, is_active
      `);
    } else {
      const passwordHash = await hashPassword(p.password!);
      rows = await tenantRows(sql, actor.tenantId, sql`
        WITH new_user AS (
          INSERT INTO users (email, password_hash, is_active)
          VALUES (${p.email}, ${passwordHash}, TRUE)
          RETURNING id, email
        ),
        new_membership AS (
          INSERT INTO memberships (user_id, tenant_id, role, is_active)
          SELECT id, ${actor.tenantId}, ${p.role}, TRUE FROM new_user
          RETURNING id AS membership_id, user_id, role, is_active
        )
        SELECT new_membership.*, new_user.email
        FROM new_membership CROSS JOIN new_user
      `);
    }
    const row = rows[0] as {membership_id:number;user_id:number;role:string;is_active:boolean;email?:string}|undefined;
    if (!row) return c.json({ detail: "Unable to create membership" }, 409);
    const email = row.email ?? p.email;
    return c.json({ ...row, email }, 201);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "";
    if (code === "23505") {
      return c.json({ detail: "The account or business membership already exists" }, 409);
    }
    console.error("Member creation failed", error instanceof Error ? error.name : "unknown");
    throw error;
  }
});

members.patch("/members/:membershipId", async (c) => {
  const actor = c.get("identity");
  if (!canManage(actor.role)) return denied(c);
  const membershipId = Number(c.req.param("membershipId"));
  const parsed = roleSchema.safeParse(await c.req.json().catch(() => null));
  if (!Number.isSafeInteger(membershipId) || membershipId <= 0 || !parsed.success) {
    return c.json({ detail: "Invalid membership update" }, 422);
  }
  if (actor.role === "admin" && parsed.data.role === "admin") {
    return c.json({ detail: "Only the business owner can appoint another admin" }, 403);
  }
  const sql = database(c.env);
  const rows = await tenantRows(sql, actor.tenantId, sql`
    WITH changed AS (
      UPDATE memberships
      SET role = ${parsed.data.role}
      WHERE id = ${membershipId} AND tenant_id = ${actor.tenantId}
        AND role <> 'owner'
        AND (${actor.role} = 'owner' OR role <> 'admin')
        AND (${actor.role} = 'owner' OR ${parsed.data.role} <> 'admin')
      RETURNING id AS membership_id, user_id, tenant_id, role
    ),
    revoked AS (
      UPDATE refresh_token_sessions s SET revoked_at = NOW()
      FROM changed
      WHERE s.user_id = changed.user_id AND s.tenant_id = changed.tenant_id
        AND s.revoked_at IS NULL
      RETURNING s.id
    )
    SELECT changed.membership_id, changed.user_id, changed.role FROM changed
  `);
  const row = rows[0] as {membership_id:number;user_id:number;role:string}|undefined;
  if (!row) return c.json({ detail: "Membership not found or your role cannot change it" }, 404);
  return c.json(row);
});

members.delete("/members/:membershipId", async (c) => {
  const actor = c.get("identity");
  if (!canManage(actor.role)) return denied(c);
  const membershipId = Number(c.req.param("membershipId"));
  if (!Number.isSafeInteger(membershipId) || membershipId <= 0) {
    return c.json({ detail: "Invalid membership identifier" }, 422);
  }
  const sql = database(c.env);
  const rows = await tenantRows(sql, actor.tenantId, sql`
    WITH deactivated AS (
      UPDATE memberships
      SET is_active = FALSE
      WHERE id = ${membershipId} AND tenant_id = ${actor.tenantId}
        AND role <> 'owner' AND user_id <> ${actor.userId}
        AND (${actor.role} = 'owner' OR role <> 'admin')
      RETURNING id AS membership_id, user_id, tenant_id
    ),
    revoked AS (
      UPDATE refresh_token_sessions s SET revoked_at = NOW()
      FROM deactivated
      WHERE s.user_id = deactivated.user_id AND s.tenant_id = deactivated.tenant_id
        AND s.revoked_at IS NULL
      RETURNING s.id
    )
    SELECT membership_id FROM deactivated
  `);
  if (!rows[0]) return c.json({ detail: "Membership not found or cannot be deactivated" }, 404);
  return c.json({ message: "Business membership deactivated; refresh sessions revoked" });
});

export { members as memberRoutes };
