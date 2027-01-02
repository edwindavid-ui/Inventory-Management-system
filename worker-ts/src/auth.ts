import { Hono } from "hono";
import { z } from "zod";
import { argon2id } from "hash-wasm";
import { database } from "./db";
import { signAccessToken, verifyPassword } from "./security";
import type { AppVariables, Env } from "./env";

const auth = new Hono<{ Bindings: Env; Variables: AppVariables }>();

auth.use("*", async (c, next) => {
  const limiter = c.env.AUTH_RATE_LIMITER;
  if (!limiter) {
    if (c.env.APP_ENV !== "development") return c.json({ detail: "Authentication protection is not configured" }, 503);
    return next();
  }
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  const result = await limiter.limit({ key: ip });
  if (!result.success) return c.json({ detail: "Too many authentication attempts; try again shortly" }, 429, { "Retry-After": "60" });
  await next();
});
const registerSchema = z.object({
  business_name: z.string().trim().min(2).max(160),
  business_slug: z.string().trim().min(3).max(180).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  email: z.string().trim().email().max(255).transform(v => v.toLowerCase()),
  password: z.string().min(12).max(128),
});
const loginSchema = z.object({
  email: z.string().trim().email().max(255).transform(v => v.toLowerCase()),
  password: z.string().min(1).max(128),
  business_slug: z.string().trim().min(3).max(180),
});
const tokenSchema = z.object({ refresh_token: z.string().min(32).max(256) });
// Fixed-cost verification for unknown/inactive accounts reduces email enumeration by timing.
const DUMMY_PASSWORD_HASH = "$argon2id$v=19$m=19456,t=2,p=1$2rHUmgq1R7MQn0i4I0VxPA$xOkFze2ZARG5UXRAseWV2mzLmL0lV8ZmZF96zZZ9hyU";

type Role = "owner" | "admin" | "manager" | "staff";
type AuthIdentity = { userId: number; tenantId: number; role: Role; email: string };

function newRefreshToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function hashRefreshToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const encoded = await argon2id({
    password, salt, parallelism: 1, iterations: 2, memorySize: 19456,
    hashLength: 32, outputType: "encoded",
  });
  if (typeof encoded !== "string") throw new Error("Password hashing failed");
  return encoded;
}

async function issueTokens(identity: AuthIdentity, env: Env, sql: ReturnType<typeof database>, refreshToken: string, refreshHash: string) {
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await sql`
    INSERT INTO refresh_token_sessions (user_id, tenant_id, token_hash, expires_at)
    VALUES (${identity.userId}, ${identity.tenantId}, ${refreshHash}, ${expiresAt.toISOString()})
  `;
  const accessToken = await signAccessToken(identity, env);
  return {
    access_token: accessToken,
    token_type: "bearer",
    expires_in: 900,
    refresh_token: refreshToken,
    refresh_expires_at: expiresAt.toISOString(),
    tenant: { id: identity.tenantId },
    user: { id: identity.userId, email: identity.email, role: identity.role },
  };
}

auth.post("/register", async (c) => {
  const parsed = registerSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ detail: "Invalid registration details", errors: parsed.error.flatten() }, 422);
  const p = parsed.data;
  const passwordHash = await hashPassword(p.password);
  const refreshToken = newRefreshToken();
  const refreshHash = await hashRefreshToken(refreshToken);
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const sql = c.get("db");
  try {
    const rows = await sql`
      WITH new_tenant AS (
        INSERT INTO tenants (name, slug, is_active)
        VALUES (${p.business_name}, ${p.business_slug}, TRUE)
        RETURNING id, name, slug
      ),
      new_user AS (
        INSERT INTO users (email, password_hash, is_active)
        VALUES (${p.email}, ${passwordHash}, TRUE)
        RETURNING id, email
      ),
      new_membership AS (
        INSERT INTO memberships (user_id, tenant_id, role, is_active)
        SELECT new_user.id, new_tenant.id, 'owner', TRUE
        FROM new_user CROSS JOIN new_tenant
        RETURNING user_id, tenant_id, role
      ),
      new_session AS (
        INSERT INTO refresh_token_sessions (user_id, tenant_id, token_hash, expires_at)
        SELECT user_id, tenant_id, ${refreshHash}, ${expiresAt.toISOString()}
        FROM new_membership
      )
      SELECT new_user.id AS user_id, new_user.email, new_tenant.id AS tenant_id,
             new_tenant.name AS tenant_name, new_tenant.slug, new_membership.role
      FROM new_user CROSS JOIN new_tenant CROSS JOIN new_membership
    `;
    const row = rows[0] as {user_id:number;email:string;tenant_id:number;tenant_name:string;slug:string;role:Role}|undefined;
    if (!row) return c.json({ detail: "Unable to create business account" }, 409);
    const accessToken = await signAccessToken({
      userId: row.user_id, tenantId: row.tenant_id, role: row.role, email: row.email,
    }, c.env);
    return c.json({
      access_token: accessToken, token_type: "bearer", expires_in: 900,
      refresh_token: refreshToken, refresh_expires_at: expiresAt.toISOString(),
      tenant: { id: row.tenant_id, name: row.tenant_name, slug: row.slug },
      user: { id: row.user_id, email: row.email, role: row.role },
    }, 201);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "";
    if (code === "23505") {
      return c.json({ detail: "An account or business with these details already exists" }, 409);
    }
    console.error("Registration failed", error instanceof Error ? error.name : "unknown");
    throw error;
  }
});

auth.post("/login", async (c) => {
  const parsed = loginSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ detail: "Invalid login details" }, 422);
  const p = parsed.data;
  const sql = database(c.env);
  const rows = await sql`
    SELECT u.id AS user_id, u.email, u.password_hash, u.is_active AS user_active,
           t.id AS tenant_id, t.name AS tenant_name, t.slug, t.is_active AS tenant_active,
           m.role, m.is_active AS membership_active
    FROM users u
    JOIN tenants t ON t.slug = ${p.business_slug}
    LEFT JOIN memberships m ON m.user_id = u.id AND m.tenant_id = t.id
    WHERE u.email = ${p.email}
    LIMIT 1
  `;
  const row = rows[0] as {
    user_id:number; email:string; password_hash:string; user_active:boolean;
    tenant_id:number; tenant_name:string; slug:string; tenant_active:boolean;
    role:Role|null; membership_active:boolean|null;
  }|undefined;
  const passwordValid = await verifyPassword(p.password, row?.password_hash ?? DUMMY_PASSWORD_HASH);
  if (!row || !row.user_active || !row.tenant_active || !passwordValid) {
    return c.json({ detail: "Invalid email, password, or business" }, 401);
  }
  if (!row.membership_active || !row.role) {
    return c.json({ detail: "You do not have access to this business" }, 403);
  }
  const identity: AuthIdentity = { userId: row.user_id, tenantId: row.tenant_id, role: row.role, email: row.email };
  const refreshToken = newRefreshToken();
  const refreshHash = await hashRefreshToken(refreshToken);
  try {
    const result = await issueTokens(identity, c.env, c.get("db"), refreshToken, refreshHash);
    return c.json({ ...result, tenant: { id: row.tenant_id, name: row.tenant_name, slug: row.slug } });
  } catch {
    return c.json({ detail: "Unable to create login session" }, 503);
  }
});

auth.post("/refresh", async (c) => {
  const parsed = tokenSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ detail: "Invalid refresh token" }, 422);
  const oldHash = await hashRefreshToken(parsed.data.refresh_token);
  const newToken = newRefreshToken();
  const newHash = await hashRefreshToken(newToken);
  const sql = database(c.env);
  try {
    const rows = await sql`
      WITH rotated AS (
        UPDATE refresh_token_sessions s
        SET revoked_at = NOW(), replaced_by_hash = ${newHash}
        FROM memberships m
        JOIN users u ON u.id = m.user_id AND u.is_active = TRUE
        JOIN tenants t ON t.id = m.tenant_id AND t.is_active = TRUE
        WHERE s.token_hash = ${oldHash}
          AND s.revoked_at IS NULL
          AND s.expires_at > NOW()
          AND m.user_id = s.user_id AND m.tenant_id = s.tenant_id
          AND m.is_active = TRUE
        RETURNING s.user_id, s.tenant_id, m.role, u.email
      ),
      created AS (
        INSERT INTO refresh_token_sessions (user_id, tenant_id, token_hash, expires_at)
        SELECT user_id, tenant_id, ${newHash}, NOW() + INTERVAL '30 days'
        FROM rotated
        RETURNING user_id, tenant_id, expires_at
      )
      SELECT rotated.user_id, rotated.tenant_id, rotated.role, rotated.email, created.expires_at
      FROM rotated JOIN created USING (user_id, tenant_id)
    `;
    const row = rows[0] as {user_id:number;tenant_id:number;role:Role;email:string;expires_at:string}|undefined;
    if (row) {
      const identity: AuthIdentity = { userId: row.user_id, tenantId: row.tenant_id, role: row.role, email: row.email };
      const accessToken = await signAccessToken(identity, c.env);
      return c.json({
        access_token: accessToken, token_type: "bearer", expires_in: 900,
        refresh_token: newToken, refresh_expires_at: new Date(row.expires_at).toISOString(),
      });
    }
    const states = await sql`
      SELECT id, user_id, tenant_id, revoked_at, replaced_by_hash, expires_at
      FROM refresh_token_sessions WHERE token_hash = ${oldHash} LIMIT 1
    `;
    const state = states[0] as {id:number;user_id:number;tenant_id:number;revoked_at:string|null;replaced_by_hash:string|null;expires_at:string}|undefined;
    if (!state) return c.json({ detail: "Invalid refresh token" }, 401);
    if (state.revoked_at && state.replaced_by_hash) {
      await sql`
        UPDATE refresh_token_sessions SET revoked_at = NOW()
        WHERE user_id = ${state.user_id} AND tenant_id = ${state.tenant_id}
          AND revoked_at IS NULL
      `;
      return c.json({ detail: "Refresh token reuse detected; sessions revoked" }, 401);
    }
    if (!state.revoked_at && new Date(state.expires_at).getTime() <= Date.now()) {
      await sql`UPDATE refresh_token_sessions SET revoked_at = NOW() WHERE id = ${state.id} AND revoked_at IS NULL`;
      return c.json({ detail: "Refresh token has expired" }, 401);
    }
    if (!state.revoked_at) {
      await sql`UPDATE refresh_token_sessions SET revoked_at = NOW() WHERE id = ${state.id} AND revoked_at IS NULL`;
    }
    return c.json({ detail: "Refresh token is revoked or account access is inactive" }, 401);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code) : "unknown";
    console.error("Refresh failed", error instanceof Error ? error.name : "unknown", code, error instanceof Error ? error.message.slice(0, 240) : "non-error throw");
    return c.json({ detail: "Unable to refresh session" }, 503);
  }
});

export async function logoutSession(sql: ReturnType<typeof database>, userId: number, tenantId: number, token: string): Promise<void> {
  const hash = await hashRefreshToken(token);
  await sql`
    UPDATE refresh_token_sessions SET revoked_at = NOW()
    WHERE token_hash = ${hash} AND user_id = ${userId} AND tenant_id = ${tenantId}
      AND revoked_at IS NULL
  `;
}

export { auth as authRoutes };
