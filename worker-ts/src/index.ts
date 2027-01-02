import { Hono } from "hono";
import { cors } from "hono/cors";
import type { AppVariables, Env } from "./env";
import { createRequestDatabase, type SqlTag } from "./db";
import { loadActiveIdentity } from "./security";
import { authRoutes, logoutSession } from "./auth";
import { memberRoutes } from "./members";
import { z } from "zod";
import { listProducts, createProduct, getProduct, updateProduct, listCategories, createCategory, listCustomers, createCustomer, getCustomer, updateCustomer, listSuppliers, createSupplier, getSupplier, updateSupplier, adjustStock, listStockMovements, deleteProduct, deleteCategory, listProductsByCategory, listProductsBySupplier, deleteSupplier, deleteCustomer } from "./inventory";
import { listOrders, createOrder, getOrder, addOrderItem, updateOrderItem, updateOrderStatus, listCustomerOrders, deleteOrder } from "./orders";
import { initializePayment, verifyPayment, paystackWebhook, listPayments, getPayment } from "./payments";
import { analyticsDashboard, salesHistory, productPerformance, businessRecommendations, customerPerformance, categoryPerformance, inventoryDepletionForecast, analyticsStockMovements, salesForecast } from "./analytics";
import { createProductImageUpload, completeProductImageUpload, getProductImage, deleteProductImage, listProductImages, productImageStorageStatus } from "./storage";

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

function requestDatabase(env: Env): SqlTag {
  let adapter: SqlTag | undefined;
  const getAdapter = () => adapter ??= createRequestDatabase(env);
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) =>
    getAdapter()(strings, ...values)) as SqlTag;
  sql.transaction = (statements) => getAdapter().transaction(statements);
  sql.close = async () => { if (adapter) await adapter.close?.(); };
  return sql;
}

app.use("*", async (c, next) => {
  const configured = (c.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",").map((origin) => origin.trim()).filter(Boolean);
  const allowed = configured.length
    ? configured
    : c.env.APP_ENV === "development"
      ? ["http://localhost:3000", "http://localhost:5173"]
      : [];
  return cors({
    origin: (origin) => allowed.includes(origin) ? origin : "",
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Authorization", "Content-Type", "X-Idempotency-Key", "X-Request-ID"],
    exposeHeaders: ["Retry-After", "X-Request-ID"],
    credentials: true,
    maxAge: 600,
  })(c, next);
});

app.use("*", async (c, next) => {
  const supplied = c.req.header("X-Request-ID") ?? "";
  const requestId = /^[A-Za-z0-9._:-]{8,128}$/.test(supplied) ? supplied : crypto.randomUUID();
  c.set("requestId", requestId);
  await next();
  c.header("X-Request-ID", requestId);
});

app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  c.header("Cache-Control", "no-store");
  if (new URL(c.req.url).protocol === "https:") {
    c.header("Strict-Transport-Security", "max-age=31536000");
  }
});

app.use("*", async (c, next) => {
  const method = c.req.method.toUpperCase();
  const rawLength = c.req.header("Content-Length");
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && rawLength !== undefined) {
    const contentLength = Number(rawLength);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      return c.json({ detail: "Invalid Content-Length" }, 400);
    }
    if (contentLength > 1_048_576) {
      return c.json({ detail: "Request body exceeds the 1 MiB API limit" }, 413);
    }
  }
  await next();
});

// A lazy SQL client is scoped to this request, never shared across invocations.
app.use("*", async (c, next) => {
  const sql = requestDatabase(c.env);
  c.set("db", sql);
  try {
    await next();
  } finally {
    // Node-based integration tests need explicit socket cleanup; Workers do not.
    if (c.env.APP_ENV === "test") await sql.close?.();
  }
});

app.get("/", (c) => c.json({ message: "Inventory Management API v2" }));
app.get("/health", (c) => c.json({ status: "ok", version: "2.0.0" }));

// Public authentication endpoints; tenant identity is established only by login/refresh.
app.route("/auth", authRoutes);
app.post("/payments/webhook", paystackWebhook);

app.get("/ready", async (c) => {
  try {
    const sql = c.get("db");
    await sql`SELECT 1 AS ready`;
    return c.json({ status: "ready", database: "connected" });
  } catch {
    return c.json({ status: "not_ready", database: "unavailable" }, 503);
  }
});

app.use("/v2/*", async (c, next) => {
  const authorization = c.req.header("Authorization") ?? "";
  const [scheme, token] = authorization.split(" ", 2);
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return c.json({ detail: "A valid bearer access token is required" }, 401, {
      "WWW-Authenticate": "Bearer",
    });
  }
  try {
    const identity = await loadActiveIdentity(token, c.env, c.get("db"));
    c.set("identity", identity);
  } catch {
    return c.json({ detail: "Invalid, expired, or inactive access token" }, 401, {
      "WWW-Authenticate": "Bearer",
    });
  }

  const limiter = c.env.API_RATE_LIMITER;
  if (!limiter && c.env.APP_ENV !== "development") {
    return c.json({ detail: "API rate limiting is not configured" }, 503);
  }
  if (limiter) {
    let result: { success: boolean };
    try {
      const identity = c.get("identity");
      const method = c.req.method.toUpperCase();
      const path = c.req.path;
      const delta = path.startsWith("/v2/analytics/") ? 4
        : path === "/v2/payments/initialize" ? 5
        : ["POST", "PUT", "PATCH", "DELETE"].includes(method) ? 2
        : 1;
      result = await limiter.limit({
        key: `tenant:${identity.tenantId}:user:${identity.userId}`,
        delta,
      });
    } catch {
      return c.json({ detail: "API rate limiting is temporarily unavailable" }, 503);
    }
    if (!result.success) {
      return c.json({ detail: "API rate limit exceeded; try again shortly" }, 429, { "Retry-After": "60" });
    }
  }
  await next();
});

app.get("/v2/storage/status", productImageStorageStatus);
app.get("/v2/products", listProducts);
app.get("/v2/products/images", listProductImages);
app.post("/v2/products", createProduct);
app.get("/v2/products/:productId", getProduct);
app.patch("/v2/products/:productId", updateProduct);
app.put("/v2/products/:productId", updateProduct);
app.delete("/v2/products/:productId", deleteProduct);
app.post("/v2/products/:productId/image/upload-url", createProductImageUpload);
app.post("/v2/products/:productId/image/complete", completeProductImageUpload);
app.get("/v2/products/:productId/image", getProductImage);
app.delete("/v2/products/:productId/image", deleteProductImage);
app.patch("/v2/products/:productId/stock", adjustStock);
app.get("/v2/stock-movements", listStockMovements);
app.get("/v2/categories", listCategories);
app.post("/v2/categories", createCategory);
app.get("/v2/categories/:categoryId/products", listProductsByCategory);
app.delete("/v2/categories/:categoryId", deleteCategory);
app.get("/v2/customers", listCustomers);
app.post("/v2/customers", createCustomer);
app.get("/v2/customers/:customerId", getCustomer);
app.get("/v2/customers/:customerId/orders", listCustomerOrders);
app.patch("/v2/customers/:customerId", updateCustomer);
app.put("/v2/customers/:customerId", updateCustomer);
app.delete("/v2/customers/:customerId", deleteCustomer);
app.get("/v2/suppliers", listSuppliers);
app.post("/v2/suppliers", createSupplier);
app.get("/v2/suppliers/:supplierId", getSupplier);
app.patch("/v2/suppliers/:supplierId", updateSupplier);
app.get("/v2/suppliers/:supplierId/products", listProductsBySupplier);
app.delete("/v2/suppliers/:supplierId", deleteSupplier);
app.get("/v2/orders", listOrders);
app.post("/v2/orders", createOrder);
app.get("/v2/orders/:orderId", getOrder);
app.delete("/v2/orders/:orderId", deleteOrder);
app.post("/v2/orders/:orderId/items", addOrderItem);
app.patch("/v2/orders/:orderId/items/:itemId", updateOrderItem);
app.patch("/v2/orders/:orderId/status", updateOrderStatus);
app.get("/v2/payments", listPayments);
app.get("/v2/payments/:transactionId", getPayment);
app.get("/v2/analytics/dashboard", analyticsDashboard);
app.get("/v2/analytics/sales", salesHistory);
app.get("/v2/analytics/products/performance", productPerformance);
app.get("/v2/analytics/recommendations", businessRecommendations);
app.get("/v2/analytics/customers/performance", customerPerformance);
app.get("/v2/analytics/categories/performance", categoryPerformance);
app.get("/v2/analytics/inventory/depletion-forecast", inventoryDepletionForecast);
app.get("/v2/analytics/stock-movements", analyticsStockMovements);
app.get("/v2/analytics/forecast", salesForecast);
app.post("/v2/payments/initialize", initializePayment);
app.post("/v2/payments/:reference/verify", verifyPayment);

app.post("/v2/auth/logout", async (c) => {
  const body = z.object({ refresh_token: z.string().min(32).max(256) }).safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ detail: "Invalid refresh token" }, 422);
  const identity = c.get("identity");
  try {
    await logoutSession(c.get("db"), identity.userId, identity.tenantId, body.data.refresh_token);
    return c.json({ message: "Session revoked" });
  } catch {
    return c.json({ detail: "Unable to revoke session" }, 503);
  }
});

app.route("/v2/auth", memberRoutes);

app.get("/v2/me", (c) => {
  const identity = c.get("identity");
  return c.json({
    user: { id: identity.userId, email: identity.email },
    business: { id: identity.tenantId },
    role: identity.role,
  });
});

app.notFound((c) => c.json({ detail: "Route not found", request_id: c.get("requestId") }, 404));
app.onError((error, c) => {
  // Log only correlation-safe metadata; never log tokens, bodies, SQL or provider secrets.
  console.error(JSON.stringify({
    event: "api_unhandled_error",
    request_id: c.get("requestId"),
    method: c.req.method,
    path: new URL(c.req.url).pathname,
    error_type: error.name,
  }));
  return c.json({ detail: "Internal server error", request_id: c.get("requestId") }, 500);
});

export default app;
