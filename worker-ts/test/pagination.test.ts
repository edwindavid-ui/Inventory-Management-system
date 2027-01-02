import { describe, expect, it } from "vitest";
import { signCursor, verifyCursor } from "../src/pagination";

const secret = "test-secret-that-is-long-enough-for-tests";

describe("signed cursor integrity and scope", () => {
  const payload = {
    v: 1 as const,
    t: 42,
    r: "products",
    s: "{}",
    p: 17,
  };

  it("round-trips a valid cursor for the same tenant, resource, and filters", async () => {
    const token = await signCursor(secret, payload);
    await expect(verifyCursor(secret, token, {
      tenantId: 42, resource: "products", scope: "{}",
    })).resolves.toMatchObject(payload);
  });

  it("rejects a cursor reused by another tenant", async () => {
    const token = await signCursor(secret, payload);
    await expect(verifyCursor(secret, token, {
      tenantId: 43, resource: "products", scope: "{}",
    })).resolves.toBeNull();
  });

  it("rejects a cursor reused for another collection or filter scope", async () => {
    const token = await signCursor(secret, payload);
    await expect(verifyCursor(secret, token, {
      tenantId: 42, resource: "customers", scope: "{}",
    })).resolves.toBeNull();
    await expect(verifyCursor(secret, token, {
      tenantId: 42, resource: "products", scope: '{"active":true}',
    })).resolves.toBeNull();
  });

  it("rejects tampered tokens and tokens signed with another secret", async () => {
    const token = await signCursor(secret, payload);
    const [encodedPayload, encodedSignature] = token.split(".");
    const tampered = encodedPayload.slice(0, -1) + (encodedPayload.endsWith("A") ? "B" : "A") + "." + encodedSignature;
    await expect(verifyCursor(secret, tampered, {
      tenantId: 42, resource: "products", scope: "{}",
    })).resolves.toBeNull();
    await expect(verifyCursor("different-secret", token, {
      tenantId: 42, resource: "products", scope: "{}",
    })).resolves.toBeNull();
  });

  it("rejects malformed and structurally invalid cursor positions", async () => {
    await expect(verifyCursor(secret, "not-a-cursor", {
      tenantId: 42, resource: "products", scope: "{}",
    })).resolves.toBeNull();
    const malformed = await signCursor(secret, { ...payload, p: -1 });
    await expect(verifyCursor(secret, malformed, {
      tenantId: 42, resource: "products", scope: "{}",
    })).resolves.toBeNull();
  });
});
