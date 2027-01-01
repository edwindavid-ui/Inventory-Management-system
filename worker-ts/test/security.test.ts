import { describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import { verifyAccessToken, verifyPassword } from "../src/security";
import { hashPassword } from "../src/auth";
import type { Env } from "../src/env";

const secret = "test-only-secret-with-at-least-32-bytes";
const env = {
  APP_ENV: "test",
  JWT_SECRET_KEY: secret,
  HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
} as unknown as Env;
const key = new TextEncoder().encode(secret);

async function legacyPythonToken(overrides: Record<string, unknown> = {}, signingKey = key) {
  return new SignJWT({
    tenant_id: 17,
    role: "owner",
    type: "access",
    ...overrides,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("42")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(signingKey);
}

describe("access-token compatibility and validation", () => {
  it("accepts a valid Python-style HS256 token without issuer or audience", async () => {
    const token = await legacyPythonToken();
    const claims = await verifyAccessToken(token, env);
    expect(claims.sub).toBe("42");
    expect(claims.tenant_id).toBe(17);
    expect(claims.role).toBe("owner");
  });

  it("rejects expired tokens", async () => {
    const token = await new SignJWT({ tenant_id: 17, role: "owner", type: "access" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("42")
      .setExpirationTime("0s")
      .sign(key);
    await expect(verifyAccessToken(token, env)).rejects.toThrow();
  });

  it("rejects a token signed with another secret", async () => {
    const wrongKey = new TextEncoder().encode("different-secret-with-at-least-32-bytes");
    const token = await legacyPythonToken({}, wrongKey);
    await expect(verifyAccessToken(token, env)).rejects.toThrow();
  });

  it("rejects refresh tokens presented as access tokens", async () => {
    const token = await legacyPythonToken({ type: "refresh" });
    await expect(verifyAccessToken(token, env)).rejects.toThrow("Invalid access-token claims");
  });

  it("rejects unknown roles and invalid tenant identifiers", async () => {
    const badRole = await legacyPythonToken({ role: "superuser" });
    const badTenant = await legacyPythonToken({ tenant_id: -1 });
    await expect(verifyAccessToken(badRole, env)).rejects.toThrow("Invalid access-token claims");
    await expect(verifyAccessToken(badTenant, env)).rejects.toThrow("Invalid access-token claims");
  });
});


describe("Python Argon2id password-hash compatibility", () => {
  const pythonHash = "$argon2id$v=19$m=19456,t=2,p=1$2rHUmgq1R7MQn0i4I0VxPA$xOkFze2ZARG5UXRAseWV2mzLmL0lV8ZmZF96zZZ9hyU";
  const password = "test-password-for-python-hash-compatibility";

  it("verifies a hash using the existing Python Argon2id parameters", async () => {
    await expect(verifyPassword(password, pythonHash)).resolves.toBe(true);
  });

  it("rejects an incorrect password and unsupported hash schemes", async () => {
    await expect(verifyPassword("incorrect-password", pythonHash)).resolves.toBe(false);
    await expect(verifyPassword(password, "$2b$unsupported-bcrypt-hash")).resolves.toBe(false);
  });
});


describe("new password hash generation", () => {
  it("creates a Python-compatible Argon2id PHC hash", async () => {
    const encoded = await hashPassword("a-long-enough-test-password");
    expect(encoded).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    await expect(verifyPassword("a-long-enough-test-password", encoded)).resolves.toBe(true);
    await expect(verifyPassword("not-the-password", encoded)).resolves.toBe(false);
  });
});
