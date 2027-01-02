import { jwtVerify, SignJWT } from "jose";
import { argon2id, setWASMModules } from "argon2-wasm-edge";
import argon2WASM from "argon2-wasm-edge/wasm/argon2.wasm";
import blake2bWASM from "argon2-wasm-edge/wasm/blake2b.wasm";
import type { Env, Identity } from "./env";
import { database } from "./db";

// The unit-test runtime is Node, where the package can compile its embedded
// binaries. Cloudflare workerd forbids that operation, so register the
// precompiled modules once before handling staging/production requests.
let wasmConfigured = false;
export function configurePasswordHashing(env?: Env): void {
  if (!env || env.APP_ENV === "test" || wasmConfigured) return;
  void setWASMModules({ argon2WASM, blake2bWASM });
  wasmConfigured = true;
}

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

function decodeHashPart(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const decoded = atob(padded);
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

/** Hash with Argon2id using precompiled WASM modules supported by Cloudflare Workers. */
export async function hashPassword(password: string, env?: Env): Promise<string> {
  configurePasswordHashing(env);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const encoded = await argon2id({
    password,
    salt,
    parallelism: 1,
    iterations: 2,
    memorySize: 19456,
    hashLength: 32,
    outputType: "encoded",
  });
  if (typeof encoded !== "string") throw new Error("Password hashing failed");
  return encoded;
}

/**
 * Verify standard Argon2id v=19 hashes, including existing Python/hash-wasm
 * hashes. Bounds are checked before allocating memory from stored parameters.
 */
export async function verifyPassword(password: string, encodedHash: string, env?: Env): Promise<boolean> {
  configurePasswordHashing(env);
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/_-]+)\$([A-Za-z0-9+/_-]+)$/.exec(encodedHash);
  if (!match) return false;

  const memorySize = Number(match[1]);
  const iterations = Number(match[2]);
  const parallelism = Number(match[3]);
  if (
    !Number.isSafeInteger(memorySize) || memorySize < 8 * parallelism || memorySize > 65536 ||
    !Number.isSafeInteger(iterations) || iterations < 1 || iterations > 10 ||
    !Number.isSafeInteger(parallelism) || parallelism < 1 || parallelism > 4
  ) return false;

  try {
    const salt = decodeHashPart(match[4]);
    const expected = decodeHashPart(match[5]);
    if (salt.length < 8 || salt.length > 64 || expected.length < 16 || expected.length > 64) return false;

    const actual = await argon2id({
      password,
      salt,
      parallelism,
      iterations,
      memorySize,
      hashLength: expected.length,
      outputType: "encoded",
    });
    return typeof actual === "string" &&
      constantTimeEqual(encoder.encode(actual), encoder.encode(encodedHash));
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
