export type CursorPayload = {
  v: 1;
  t: number;
  r: string;
  s: string;
  p: number | { created_at: string; id: number };
};

function encode(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decode(value: string): string {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signCursor(secret: string, payload: CursorPayload): Promise<string> {
  const encoded = encode(JSON.stringify(payload));
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    new TextEncoder().encode(encoded),
  );
  return encoded + "." + encode(String.fromCharCode(...new Uint8Array(signature)));
}

export async function verifyCursor(
  secret: string,
  token: string,
  expected: { tenantId: number; resource: string; scope: string },
): Promise<CursorPayload | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const signatureBytes = Uint8Array.from(decode(parts[1]), character => character.charCodeAt(0));
    const valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      signatureBytes,
      new TextEncoder().encode(parts[0]),
    );
    if (!valid) return null;
    const payload = JSON.parse(decode(parts[0])) as CursorPayload;
    if (payload.v !== 1 || payload.t !== expected.tenantId ||
        payload.r !== expected.resource || payload.s !== expected.scope) return null;
    if (typeof payload.p === "number") {
      if (!Number.isSafeInteger(payload.p) || payload.p <= 0) return null;
    } else if (!payload.p || typeof payload.p !== "object" ||
      typeof payload.p.created_at !== "string" || !Number.isFinite(Date.parse(payload.p.created_at)) ||
      !Number.isSafeInteger(payload.p.id) || payload.p.id <= 0) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}
