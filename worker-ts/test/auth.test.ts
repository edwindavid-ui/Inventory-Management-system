import { describe, expect, it, vi } from "vitest";
import app from "../src/index";
import type { Env } from "../src/env";

function env(overrides: Partial<Env> = {}): Env {
  return {
    APP_ENV: "staging",
    JWT_SECRET_KEY: "test-only-secret-with-at-least-32-bytes",
    HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
    ...overrides,
  } as Env;
}

describe("authentication edge protection", () => {
  it("rejects authentication requests when the rate-limit binding is missing outside development", async () => {
    const response = await app.request("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }, env());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ detail: "Authentication protection is not configured" });
  });

  it("blocks requests when Cloudflare's authentication rate limiter rejects the IP", async () => {
    const limit = vi.fn().mockResolvedValue({ success: false });
    const response = await app.request("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({}),
    }, env({ AUTH_RATE_LIMITER: { limit } }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(limit).toHaveBeenCalledWith({ key: "203.0.113.10" });
  });

  it("continues to request validation when the rate limiter allows the request", async () => {
    const limit = vi.fn().mockResolvedValue({ success: true });
    const response = await app.request("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.11" },
      body: JSON.stringify({}),
    }, env({ AUTH_RATE_LIMITER: { limit } }));
    expect(response.status).toBe(422);
    expect(limit).toHaveBeenCalledOnce();
  });
  it("validates recovery email input without looking up an account", async () => {
    const response = await app.request("/auth/recovery/request", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "not-an-email" }),
    }, env({ AUTH_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) } }));
    expect(response.status).toBe(422);
  });

  it("rejects weak passwords on the recovery reset endpoint", async () => {
    const response = await app.request("/auth/recovery/reset", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "a".repeat(48), password: "short" }),
    }, env({ AUTH_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) } }));
    expect(response.status).toBe(422);
  });
});
