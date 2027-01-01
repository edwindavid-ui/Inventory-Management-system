import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import type { Env } from "./env";

export function database(env: Env): NeonQueryFunction<false, false> {
  if (!env.HYPERDRIVE?.connectionString) {
    throw new Error("Staging database binding is unavailable");
  }
  return neon(env.HYPERDRIVE.connectionString, {
    fetchOptions: { cache: "no-store" },
  });
}

/**
 * Execute a tenant-owned query inside one PostgreSQL transaction with the
 * RLS tenant context set transaction-locally. Callers must never interpolate
 * user-controlled SQL; use Neon tagged-template parameters.
 */
export async function tenantQuery<T>(
  sql: NeonQueryFunction<false, false>,
  tenantId: number,
  statement: ReturnType<NeonQueryFunction<false, false>>,
): Promise<T[]> {
  const results = await sql.transaction([
    sql`SELECT set_config('app.current_tenant_id', ${String(tenantId)}, true)`,
    statement,
  ]);
  return (results[1] ?? []) as T[];
}
