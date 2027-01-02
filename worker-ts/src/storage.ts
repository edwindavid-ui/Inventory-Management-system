import { z } from "zod";
import type { Context } from "hono";
import type { AppVariables, Env } from "./env";
import type { SqlTag } from "./db";

type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const URL_TTL_SECONDS = 300;
const imageInput = z.object({
  content_type: z.enum(["image/jpeg", "image/png", "image/webp"]),
  file_size: z.number().int().positive().max(MAX_IMAGE_BYTES),
});
const extension: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

function canWrite(c: Ctx) {
  return ["owner", "admin", "manager"].includes(c.get("identity").role);
}
function storageConfig(env: Env) {
  const { B2_ENDPOINT, B2_REGION, B2_BUCKET, B2_KEY_ID, B2_APPLICATION_KEY } = env;
  if (!B2_ENDPOINT || !B2_REGION || !B2_BUCKET || !B2_KEY_ID || !B2_APPLICATION_KEY) return null;
  const endpoint = new URL(B2_ENDPOINT);
  if (endpoint.protocol !== "https:" || endpoint.pathname !== "/" || endpoint.search || endpoint.hash ||
      endpoint.hostname !== `s3.${B2_REGION}.backblazeb2.com`) {
    throw new Error("B2_ENDPOINT must match the HTTPS S3 endpoint and region shown for this B2 bucket");
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(B2_BUCKET)) {
    throw new Error("B2_BUCKET is not a valid bucket name");
  }
  return { endpoint, region: B2_REGION, bucket: B2_BUCKET, keyId: B2_KEY_ID, secret: B2_APPLICATION_KEY };
}
const encoder = new TextEncoder();
function hex(bytes: ArrayBuffer | Uint8Array) {
  return [...(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))].map((v) => v.toString(16).padStart(2, "0")).join("");
}
async function sha256(value: string) {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
async function hmac(key: ArrayBuffer | Uint8Array, value: string) {
  const bytes = key instanceof Uint8Array ? key : new Uint8Array(key);
  const material = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const cryptoKey = await crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(value)));
}
function encode(value: string) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}
function canonicalQuery(values: Record<string, string>) {
  return Object.entries(values)
    .map(([key, value]) => [encode(key), encode(value)] as const)
    .sort(([ak, av], [bk, bv]) => ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`).join("&");
}
export async function createPresignedB2Url(env: Env, method: "GET" | "PUT" | "HEAD" | "DELETE", key: string, contentType?: string) {
  const config = storageConfig(env);
  if (!config) throw new Error("B2 object storage is not configured");
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "") ;
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${config.region}/s3/aws4_request`;
  const uri = `/${encode(config.bucket)}/${key.split("/").map(encode).join("/")}`;
  const query: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${config.keyId}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(URL_TTL_SECONDS),
    "X-Amz-SignedHeaders": contentType ? "content-type;host" : "host",
  };
  const headers = contentType ? `content-type:${contentType.trim()}\nhost:${config.endpoint.host}\n` : `host:${config.endpoint.host}\n`;
  const signedHeaders = contentType ? "content-type;host" : "host";
  const canonical = [method, uri, canonicalQuery(query), headers, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256(canonical)].join("\n");
  let signingKey = await hmac(encoder.encode("AWS4" + config.secret), date);
  signingKey = await hmac(signingKey, config.region);
  signingKey = await hmac(signingKey, "s3");
  signingKey = await hmac(signingKey, "aws4_request");
  query["X-Amz-Signature"] = hex(await hmac(signingKey, stringToSign));
  const url = new URL(config.endpoint.toString());
  url.pathname = uri;
  url.search = canonicalQuery(query);
  return url.toString();
}
async function tenantRows<T>(c: Ctx, query: (sql: SqlTag, tenantId: number) => unknown): Promise<T[]> {
  const tenantId = c.get("identity").tenantId;
  const sql = c.get("db");
  const result = await sql.transaction([
    sql`SELECT set_config('app.current_tenant_id', ${String(tenantId)}, true)`,
    query(sql, tenantId) as never,
  ]);
  return (result[1] ?? []) as T[];
}
function productIdFrom(c: Ctx) {
  const id = Number(c.req.param("productId"));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function productImageStorageStatus(c: Ctx) {
  try {
    return c.json({ product_images_enabled: Boolean(storageConfig(c.env)) });
  } catch {
    return c.json({ product_images_enabled: false });
  }
}

export async function createProductImageUpload(c: Ctx) {
  if (!canWrite(c)) return c.json({ detail: "Insufficient role permissions" }, 403);
  const config = storageConfig(c.env);
  if (!config) return c.json({ detail: "Product image storage is not configured yet" }, 503);
  const productId = productIdFrom(c);
  if (!productId) return c.json({ detail: "Invalid product identifier" }, 422);
  const parsed = imageInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ detail: "Only JPEG, PNG or WebP images up to 5 MB are accepted" }, 422);
  const product = await tenantRows<{ id: number }>(c, (sql, tenantId) => sql`
    SELECT id FROM products WHERE tenant_id = ${tenantId} AND id = ${productId}
  `);
  if (!product[0]) return c.json({ detail: "Product not found" }, 404);
  const identity = c.get("identity");
  const objectKey = `tenants/${identity.tenantId}/products/${productId}/${crypto.randomUUID()}.${extension[parsed.data.content_type]}`;
  const rows = await tenantRows<{ object_key: string }>(c, (sql, tenantId) => sql`
    INSERT INTO product_images (tenant_id, product_id, object_key, content_type, byte_size, status)
    VALUES (${tenantId}, ${productId}, ${objectKey}, ${parsed.data.content_type}, ${parsed.data.file_size}, 'pending')
    ON CONFLICT (tenant_id, product_id) DO NOTHING
    RETURNING object_key
  `);
  if (!rows[0]) return c.json({ detail: "Remove the existing product image before uploading a replacement" }, 409);
  const uploadUrl = await createPresignedB2Url(c.env, "PUT", objectKey, parsed.data.content_type);
  return c.json({
    upload_url: uploadUrl,
    method: "PUT",
    headers: { "Content-Type": parsed.data.content_type },
    expires_in: URL_TTL_SECONDS,
    max_bytes: MAX_IMAGE_BYTES,
  });
}

async function hasValidImageSignature(env: Env, key: string, contentType: string) {
  const response = await fetch(await createPresignedB2Url(env, "GET", key), {
    headers: { Range: "bytes=0-15" },
  });
  if (!response.ok) return false;
  const bytes = new Uint8Array(await response.arrayBuffer()).slice(0, 16);
  if (contentType === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (contentType === "image/png") return bytes.length >= 8 &&
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((value, index) => bytes[index] === value);
  if (contentType === "image/webp") return bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  return false;
}

export async function completeProductImageUpload(c: Ctx) {
  if (!canWrite(c)) return c.json({ detail: "Insufficient role permissions" }, 403);
  const config = storageConfig(c.env);
  if (!config) return c.json({ detail: "Product image storage is not configured yet" }, 503);
  const productId = productIdFrom(c);
  if (!productId) return c.json({ detail: "Invalid product identifier" }, 422);
  const rows = await tenantRows<{ object_key: string; content_type: string; byte_size: number }>(c, (sql, tenantId) => sql`
    SELECT object_key, content_type, byte_size FROM product_images
    WHERE tenant_id = ${tenantId} AND product_id = ${productId} AND status = 'pending'
  `);
  if (!rows[0]) return c.json({ detail: "No pending image upload exists for this product" }, 404);
  const headUrl = await createPresignedB2Url(c.env, "HEAD", rows[0].object_key);
  const response = await fetch(headUrl, { method: "HEAD" });
  if (!response.ok) return c.json({ detail: "Uploaded image could not be verified" }, 409);
  const actualSize = Number(response.headers.get("content-length") ?? 0);
  const actualType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const validSignature = actualSize > 0 && actualSize <= MAX_IMAGE_BYTES
    ? await hasValidImageSignature(c.env, rows[0].object_key, rows[0].content_type).catch(() => false)
    : false;
  if (!actualSize || actualSize > MAX_IMAGE_BYTES || actualSize !== Number(rows[0].byte_size) ||
      actualType !== rows[0].content_type || !validSignature) {
    await fetch(await createPresignedB2Url(c.env, "DELETE", rows[0].object_key), { method: "DELETE" }).catch(() => undefined);
    await tenantRows(c, (sql, tenantId) => sql`
      DELETE FROM product_images WHERE tenant_id = ${tenantId} AND product_id = ${productId} AND status = 'pending'
    `);
    return c.json({ detail: "Image size or file type did not match the authorized upload" }, 422);
  }
  await tenantRows(c, (sql, tenantId) => sql`
    UPDATE product_images SET status = 'active'
    WHERE tenant_id = ${tenantId} AND product_id = ${productId} AND object_key = ${rows[0].object_key}
  `);
  return c.json({ message: "Product image saved" });
}

export async function listProductImages(c: Ctx) {
  if (!storageConfig(c.env)) return c.json({ detail: "Product image storage is not configured yet" }, 503);
  const rows = await tenantRows<{ product_id: number; object_key: string }>(c, (sql, tenantId) => sql`
    SELECT product_id, object_key FROM product_images
    WHERE tenant_id = ${tenantId} AND status = 'active'
    ORDER BY created_at DESC LIMIT 100
  `);
  const entries = await Promise.all(rows.map(async (row) => [
    String(row.product_id),
    await createPresignedB2Url(c.env, "GET", row.object_key),
  ] as const));
  return c.json({ images: Object.fromEntries(entries), expires_in: URL_TTL_SECONDS });
}

export async function getProductImage(c: Ctx) {
  const config = storageConfig(c.env);
  if (!config) return c.json({ detail: "Product image storage is not configured yet" }, 503);
  const productId = productIdFrom(c);
  if (!productId) return c.json({ detail: "Invalid product identifier" }, 422);
  const rows = await tenantRows<{ object_key: string; content_type: string }>(c, (sql, tenantId) => sql`
    SELECT object_key, content_type FROM product_images
    WHERE tenant_id = ${tenantId} AND product_id = ${productId} AND status = 'active'
  `);
  if (!rows[0]) return c.json({ detail: "Product image not found" }, 404);
  return c.json({ url: await createPresignedB2Url(c.env, "GET", rows[0].object_key), content_type: rows[0].content_type, expires_in: URL_TTL_SECONDS });
}

export async function deleteProductImage(c: Ctx) {
  if (!canWrite(c)) return c.json({ detail: "Insufficient role permissions" }, 403);
  const config = storageConfig(c.env);
  if (!config) return c.json({ detail: "Product image storage is not configured yet" }, 503);
  const productId = productIdFrom(c);
  if (!productId) return c.json({ detail: "Invalid product identifier" }, 422);
  const rows = await tenantRows<{ object_key: string }>(c, (sql, tenantId) => sql`
    SELECT object_key FROM product_images WHERE tenant_id = ${tenantId} AND product_id = ${productId}
  `);
  if (!rows[0]) return c.json({ detail: "Product image not found" }, 404);
  const response = await fetch(await createPresignedB2Url(c.env, "DELETE", rows[0].object_key), { method: "DELETE" });
  if (!response.ok && response.status !== 404) {
    return c.json({ detail: "Image object could not be deleted; metadata was retained for retry" }, 502);
  }
  await tenantRows(c, (sql, tenantId) => sql`
    DELETE FROM product_images WHERE tenant_id = ${tenantId} AND product_id = ${productId}
      AND object_key = ${rows[0].object_key}
  `);
  return c.json({ message: "Product image deleted" });
}
