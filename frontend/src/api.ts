import type { Dashboard, Identity, Order, OrderDetail, PaymentInitialization, PaymentVerification, Product, Session } from "./types";

const API_BASE = (import.meta.env.VITE_API_BASE_URL || "https://inventory-management-api-v2-staging.princendukaihe799.workers.dev").replace(/\/$/, "");
const REFRESH_KEY = "iskora.refresh.v1";
const LEGACY_REFRESH_KEY = "stockroom.refresh.v1";
let accessToken: string | null = null;
let refreshInFlight: Promise<boolean> | null = null;

export class ApiError extends Error {
  constructor(message: string, public status: number, public payload?: unknown) {
    super(message);
    this.name = "ApiError";
  }
}

function readRefreshToken(): string | null {
  try {
    const current = sessionStorage.getItem(REFRESH_KEY);
    if (current) return current;
    const legacy = sessionStorage.getItem(LEGACY_REFRESH_KEY);
    if (legacy) {
      sessionStorage.setItem(REFRESH_KEY, legacy);
      sessionStorage.removeItem(LEGACY_REFRESH_KEY);
    }
    return legacy;
  } catch { return null; }
}
function saveSession(session: Pick<Session, "access_token" | "refresh_token">): void {
  accessToken = session.access_token;
  try { sessionStorage.setItem(REFRESH_KEY, session.refresh_token); sessionStorage.removeItem(LEGACY_REFRESH_KEY); } catch { /* Private browsing may block storage. */ }
}
export function clearSession(): void {
  accessToken = null;
  try { sessionStorage.removeItem(REFRESH_KEY); sessionStorage.removeItem(LEGACY_REFRESH_KEY); } catch { /* Storage may be unavailable. */ }
}
export function hasSessionHint(): boolean {
  return Boolean(accessToken || readRefreshToken());
}

type PageResult<T> = T[] | { items: T[]; next_cursor?: string | null; has_more?: boolean } | { data: T[] };

function unwrapList<T>(payload: PageResult<T>): T[] {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object" && "items" in payload && Array.isArray(payload.items)) return payload.items;
  if (payload && typeof payload === "object" && "data" in payload && Array.isArray(payload.data)) return payload.data;
  throw new ApiError("The server returned an unexpected list response.", 502);
}

async function parseResponse<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const detail = payload && typeof payload === "object" && "detail" in payload
      ? String((payload as { detail: unknown }).detail)
      : `Request failed (${response.status})`;
    throw new ApiError(detail, response.status, payload);
  }
  return payload as T;
}

async function refreshSession(): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const refresh_token = readRefreshToken();
    if (!refresh_token) return false;
    try {
      const response = await fetch(`${API_BASE}/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token }),
      });
      if (!response.ok) { clearSession(); return false; }
      const data = await response.json() as Pick<Session, "access_token" | "refresh_token">;
      saveSession(data);
      return true;
    } catch {
      return false;
    }
  })();
  try { return await refreshInFlight; } finally { refreshInFlight = null; }
}

async function request<T>(path: string, init: RequestInit = {}, authenticated = true): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (authenticated && accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  let response = await fetch(`${API_BASE}${path}`, { ...init, headers });
  if (authenticated && response.status === 401 && await refreshSession()) {
    const retryHeaders = new Headers(init.headers);
    if (init.body && !retryHeaders.has("Content-Type")) retryHeaders.set("Content-Type", "application/json");
    if (accessToken) retryHeaders.set("Authorization", `Bearer ${accessToken}`);
    response = await fetch(`${API_BASE}${path}`, { ...init, headers: retryHeaders });
  }
  if (response.status === 401 && authenticated) clearSession();
  return parseResponse<T>(response);
}

export async function register(input: { business_name: string; business_slug: string; email: string; password: string }): Promise<Session> {
  const session = await request<Session>("/auth/register", { method: "POST", body: JSON.stringify(input) }, false);
  saveSession(session);
  return session;
}
export async function login(input: { email: string; password: string; business_slug: string }): Promise<Session> {
  const session = await request<Session>("/auth/login", { method: "POST", body: JSON.stringify(input) }, false);
  saveSession(session);
  return session;
}
export async function restoreSession(): Promise<boolean> {
  if (accessToken) return true;
  return refreshSession();
}
export async function logout(): Promise<void> {
  const refresh_token = readRefreshToken();
  try {
    if (refresh_token) await request("/v2/auth/logout", { method: "POST", body: JSON.stringify({ refresh_token }) });
  } finally { clearSession(); }
}
export const api = {
  me: () => request<Identity>("/v2/me"),
  dashboard: () => request<Dashboard>("/v2/analytics/dashboard"),
  products: async () => unwrapList(await request<PageResult<Product>>("/v2/products?limit=8")),
  orders: async () => unwrapList(await request<PageResult<Order>>("/v2/orders?limit=8")),
  order: (orderId: number) => request<OrderDetail>(`/v2/orders/${orderId}`),
  initializePayment: (orderId: number) => request<PaymentInitialization>("/v2/payments/initialize", { method: "POST", body: JSON.stringify({ order_id: orderId }) }),
  verifyPayment: (reference: string) => request<PaymentVerification>(`/v2/payments/${encodeURIComponent(reference)}/verify`, { method: "POST" }),
};
