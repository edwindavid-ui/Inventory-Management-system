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
  it("does not expose deferred account-recovery endpoints", async () => {
    const bindings = env({ AUTH_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) } });
    const request = await app.request("/auth/recovery/request", { method: "POST" }, bindings);
    const reset = await app.request("/auth/recovery/reset", { method: "POST" }, bindings);
    expect(request.status).toBe(404);
    expect(reset.status).toBe(404);
  });
});
