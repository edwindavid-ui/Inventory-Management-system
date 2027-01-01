export interface Env {
  HYPERDRIVE: Hyperdrive;
  JWT_SECRET_KEY: string;
  PAYSTACK_SECRET_KEY?: string;
  PAYSTACK_WEBHOOK_SECRET?: string;
  PAYSTACK_WEBHOOK_SECRET_PREVIOUS?: string;
  LEGACY_TENANT_CLAIM_SECRET?: string;
  CORS_ALLOWED_ORIGINS?: string;
  APP_ENV: string;
  TRUST_PROXY_HEADERS?: string;\n  AUTH_RATE_LIMITER?: { limit(input: { key: string }): Promise<{ success: boolean }> };
}

export interface Identity {
  userId: number;
  tenantId: number;
  role: "owner" | "admin" | "manager" | "staff";
  email: string;
}

export type AppVariables = { identity: Identity };
