import { describe, expect, it } from "vitest";
import app from "../src/index";

describe("API liveness", () => {
  it("returns a versioned health response without touching the database", async () => {
    const response = await app.request("/health", {}, {
      APP_ENV: "test",
      HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
    } as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", version: "2.0.0" });
  });

  it("protects tenant member-management routes with bearer authentication", async () => {
    const response = await app.request("/v2/auth/members", {}, {
      APP_ENV: "test",
      HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
    } as never);
    expect(response.status).toBe(401);
  });

  it("rejects protected requests without a bearer token", async () => {
    const response = await app.request("/v2/me", {}, {
      APP_ENV: "test",
      HYPERDRIVE: { connectionString: "postgresql://invalid:invalid@localhost/test" },
    } as never);
    expect(response.status).toBe(401);
  });
});
