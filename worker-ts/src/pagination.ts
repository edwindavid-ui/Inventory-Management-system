export type CursorPayload = {
  v: 1;
  t: number;
  r: string;
  s: string;
  p: number | { created_at: string; id: number };
};

function encodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBytes(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function encode(value: string): string {
  return encodeBytes(new TextEncoder().encode(value));
}

function decode(value: string): string {
  return new TextDecoder().decode(decodeBytes(value));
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
  return encoded + "." + encodeBytes(new Uint8Array(signature));
}

export async function verifyCursor(
  secret: string,
  token: string,
  expected: { tenantId: number; resource: string; scope: string },
): Promise<CursorPayload | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const signatureBytes = decodeBytes(parts[1]);
    const valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      toArrayBuffer(signatureBytes),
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
