import { describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import { verifyAccessToken } from "../src/security";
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
