export interface Env {
  HYPERDRIVE: Hyperdrive;
  JWT_SECRET_KEY: string;
  RESEND_API_KEY?: string;
  AUTH_EMAIL_FROM?: string;
  AUTH_APP_URL?: string;
  PAYSTACK_SECRET_KEY?: string;
  PAYSTACK_WEBHOOK_SECRET?: string;
  PAYSTACK_WEBHOOK_SECRET_PREVIOUS?: string;
  B2_ENDPOINT?: string;
  B2_REGION?: string;
  B2_BUCKET?: string;
  B2_KEY_ID?: string;
  B2_APPLICATION_KEY?: string;
  LEGACY_TENANT_CLAIM_SECRET?: string;
  CORS_ALLOWED_ORIGINS?: string;
  APP_ENV: string;
  TRUST_PROXY_HEADERS?: string;
  AUTH_RATE_LIMITER?: { limit(input: { key: string }): Promise<{ success: boolean }> };
  API_RATE_LIMITER?: { limit(input: { key: string; delta?: number }): Promise<{ success: boolean }> };
}

export interface Identity {
  userId: number;
  tenantId: number;
  role: "owner" | "admin" | "manager" | "staff";
  email: string;
}

import type { SqlTag } from "./db";

export type AppVariables = { identity: Identity; db: SqlTag; requestId: string };
