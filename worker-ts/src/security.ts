import { jwtVerify, SignJWT } from "jose";
import { argon2Verify } from "hash-wasm";
import type { Env, Identity } from "./env";
import { database } from "./db";

const encoder = new TextEncoder();
const VALID_ROLES = new Set(["owner", "admin", "manager", "staff"]);

function jwtKey(env: Env): Uint8Array {
  if (!env.JWT_SECRET_KEY || encoder.encode(env.JWT_SECRET_KEY).byteLength < 32) {
    throw new Error("JWT_SECRET_KEY must contain at least 32 bytes");
  }
  return encoder.encode(env.JWT_SECRET_KEY);
}

export async function verifyAccessToken(token: string, env: Env) {
  // Python-issued tokens use HS256 and do not contain issuer/audience.
  // Preserve that contract while validating every identity claim strictly.
  const { payload } = await jwtVerify(token, jwtKey(env), {
    algorithms: ["HS256"],
  });
  if (
    typeof payload.sub !== "string" ||
    !/^[1-9][0-9]*$/.test(payload.sub) ||
    !Number.isSafeInteger(Number(payload.sub)) ||
    typeof payload.tenant_id !== "number" ||
    !Number.isSafeInteger(payload.tenant_id) ||
    payload.tenant_id <= 0 ||
    typeof payload.role !== "string" ||
    !VALID_ROLES.has(payload.role) ||
    payload.type !== "access" ||
    typeof payload.exp !== "number"
  ) {
    throw new Error("Invalid access-token claims");
  }
  return payload;
}

export async function signAccessToken(
  identity: Identity,
  env: Env,
  expiresIn = "15m",
): Promise<string> {
  return new SignJWT({
    tenant_id: identity.tenantId,
    role: identity.role,
    email: identity.email,
    type: "access",
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(String(identity.userId))
    .setIssuer("inventory-management-api")
    .setAudience("inventory-management-client")
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(jwtKey(env));
}

/** Verify existing Argon2id hashes so the rewrite does not force password resets. */
export async function verifyPassword(password: string, encodedHash: string): Promise<boolean> {
  if (!encodedHash.startsWith("$argon2id$")) return false;
  try {
    return await argon2Verify({ password, hash: encodedHash });
  } catch {
    return false;
  }
}

export async function loadActiveIdentity(
  token: string,
  env: Env,
  requestSql?: ReturnType<typeof database>,
): Promise<Identity> {
  const claims = await verifyAccessToken(token, env);
  const userId = Number(claims.sub);
  const tenantId = Number(claims.tenant_id);
  const sql = requestSql ?? database(env);
  const rows = await sql`
    SELECT m.user_id, m.tenant_id, m.role, u.email
    FROM memberships AS m
    JOIN users AS u ON u.id = m.user_id
    JOIN tenants AS t ON t.id = m.tenant_id
    WHERE m.user_id = ${userId}
      AND m.tenant_id = ${tenantId}
      AND m.is_active = TRUE
      AND u.is_active = TRUE
      AND t.is_active = TRUE
    LIMIT 1
  `;
  const row = rows[0] as { user_id: number; tenant_id: number; role: Identity["role"]; email: string } | undefined;
  if (!row || row.role !== claims.role) throw new Error("Inactive membership or changed role");
  return { userId: row.user_id, tenantId: row.tenant_id, role: row.role, email: row.email };
}
