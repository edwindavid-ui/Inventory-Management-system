import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import app from "../src/index";
import type { Env } from "../src/env";

const adminUrl = process.env.DATABASE_URL;
const appUrl = process.env.WORKER_TS_TEST_DATABASE_URL;
const integrationDescribe = adminUrl && appUrl ? describe : describe.skip;
const suffix = crypto.randomUUID().replaceAll("-", "");
const email = `auth-owner-${suffix}@example.test`;
const slug = `auth-workspace-${suffix.slice(0, 20)}`;
const otherSlug = `auth-other-${suffix.slice(0, 20)}`;
const password = "Integration-Only-Password-2027!";
let admin: Client;

const env = {
  APP_ENV: "test",
  JWT_SECRET_KEY: "auth-integration-test-secret-with-at-least-32-bytes",
  HYPERDRIVE: { connectionString: appUrl },
  AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
  API_RATE_LIMITER: { limit: async () => ({ success: true }) },
} as unknown as Env;

async function request(path: string, body: unknown, accessToken?: string) {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  return app.request(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, env);
}

integrationDescribe("real PostgreSQL authentication and business onboarding", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl! });
    await admin.connect();
    await admin.query(
      "INSERT INTO tenants(name, slug, is_active) VALUES ($1, $2, TRUE)",
      ["Other auth integration workspace", otherSlug],
    );
  }, 30000);

  afterAll(async () => {
    if (admin) {
      await admin.query("DELETE FROM users WHERE email = $1", [email]);
      await admin.query("DELETE FROM tenants WHERE slug = ANY($1::text[])", [[slug, otherSlug]]);
      await admin.end();
    }
  });

  it("registers an owner, authenticates the business, rotates sessions and enforces tenant membership", async () => {
    const registration = await request("/auth/register", {
      business_name: "Auth Integration Workspace",
      business_slug: slug,
      email,
      password,
    });
    expect(registration.status).toBe(201);
    const created = await registration.json() as {
      access_token: string;
      refresh_token: string;
      tenant: { id: number; slug: string };
      user: { id: number; email: string; role: string };
    };
    expect(created.tenant.slug).toBe(slug);
    expect(created.user.email).toBe(email);
    expect(created.user.role).toBe("owner");

    const me = await app.request("/v2/me", {
      headers: { Authorization: `Bearer ${created.access_token}` },
    }, env);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { id: created.user.id, email },
      business: { id: created.tenant.id },
      role: "owner",
    });

    const login = await request("/auth/login", { email, password, business_slug: slug });
    expect(login.status).toBe(200);
    const loggedIn = await login.json() as { access_token: string; refresh_token: string };
    expect(loggedIn.refresh_token).toBeTruthy();

    const wrongPassword = await request("/auth/login", {
      email, password: "Wrong-Password-2027!", business_slug: slug,
    });
    expect(wrongPassword.status).toBe(401);

    const wrongBusiness = await request("/auth/login", { email, password, business_slug: otherSlug });
    expect(wrongBusiness.status).toBe(403);

    const rotated = await request("/auth/refresh", { refresh_token: loggedIn.refresh_token });
    expect(rotated.status).toBe(200);
    const refreshed = await rotated.json() as { access_token: string; refresh_token: string };
    expect(refreshed.refresh_token).not.toBe(loggedIn.refresh_token);

    const replayed = await request("/auth/refresh", { refresh_token: loggedIn.refresh_token });
    expect(replayed.status).toBe(401);
    const revokedAfterReplay = await request("/auth/refresh", { refresh_token: refreshed.refresh_token });
    expect(revokedAfterReplay.status).toBe(401);

    const freshLogin = await request("/auth/login", { email, password, business_slug: slug });
    expect(freshLogin.status).toBe(200);
    const fresh = await freshLogin.json() as { access_token: string; refresh_token: string };
    const logout = await request("/v2/auth/logout", { refresh_token: fresh.refresh_token }, fresh.access_token);
    expect(logout.status).toBe(200);
    const afterLogout = await request("/auth/refresh", { refresh_token: fresh.refresh_token });
    expect(afterLogout.status).toBe(401);

    const duplicate = await request("/auth/register", {
      business_name: "Duplicate Workspace",
      business_slug: slug,
      email: `duplicate-${suffix}@example.test`,
      password,
    });
    expect(duplicate.status).toBe(409);
  }, 120000);
});
