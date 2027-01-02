import { Client } from "pg";
import type { Env } from "./env";

type Rows = Record<string, unknown>[];
export interface SqlQuery extends PromiseLike<Rows> {
  readonly text: string;
  readonly values: unknown[];
}
export interface SqlTag {
  (strings: TemplateStringsArray, ...values: unknown[]): SqlQuery;
  transaction(statements: SqlQuery[]): Promise<Rows[]>;
  /** Node test cleanup only; Workers rely on invocation lifecycle cleanup. */
  close?(): Promise<void>;
}

function createQuery(
  text: string,
  values: unknown[],
  execute: () => Promise<Rows>,
): SqlQuery {
  return {
    text,
    values,
    then<TResult1 = Rows, TResult2 = never>(
      onfulfilled?: ((value: Rows) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): PromiseLike<TResult1 | TResult2> {
      return execute().then(onfulfilled, onrejected);
    },
  };
}

/** Request-local PostgreSQL adapter; never share a client across Worker requests. */
export function createRequestDatabase(env: Env): SqlTag {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) throw new Error("Staging database binding is unavailable");
  const client = new Client({ connectionString });
  let connecting: Promise<Client> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work, work);
    queue = result.then(() => undefined, () => undefined);
    return result;
  };
  const ensureConnected = async () => {
    if (!connecting) connecting = client.connect();
    await connecting;
  };
  const run = (statement: SqlQuery): Promise<Rows> => serialized(async () => {
    await ensureConnected();
    const result = await client.query(statement.text, statement.values as never[]);
    return result.rows as Rows;
  });
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = "";
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < values.length) text += "$" + (i + 1);
    }
    const statement = { text, values } as SqlQuery;
    return createQuery(text, values, () => run(statement));
  }) as SqlTag;
  sql.transaction = (statements: SqlQuery[]): Promise<Rows[]> => serialized(async () => {
    await ensureConnected();
    let begun = false;
    try {
      await client.query("BEGIN");
      begun = true;
      const results: Rows[] = [];
      for (const statement of statements) {
        const result = await client.query(statement.text, statement.values as never[]);
        results.push(result.rows as Rows);
      }
      await client.query("COMMIT");
      begun = false;
      return results;
    } catch (error) {
      if (begun) { try { await client.query("ROLLBACK"); } catch { /* Preserve original error. */ } }
      throw error;
    }
  });
  sql.close = () => serialized(async () => {
    if (!connecting) return;
    try { await connecting; await client.end(); } catch { /* Test cleanup is best-effort. */ }
  });
  return sql;
}

export function database(env: Env): SqlTag {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) {
    throw new Error("Staging database binding is unavailable");
  }

  const run = async (statement: SqlQuery): Promise<Rows> => {
    const client = new Client({ connectionString });
    let connected = false;
    try {
      await client.connect();
      connected = true;
      const result = await client.query(statement.text, statement.values as never[]);
      return result.rows as Rows;
    } finally {
      if (connected) await client.end();
    }
  };

  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = "";
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < values.length) text += `$${i + 1}`;
    }
    const statement = { text, values } as SqlQuery;
    return createQuery(text, values, () => run(statement));
  }) as SqlTag;

  sql.transaction = async (statements: SqlQuery[]): Promise<Rows[]> => {
    const client = new Client({ connectionString });
    let connected = false;
    try {
      await client.connect();
      connected = true;
      await client.query("BEGIN");
      const results: Rows[] = [];
      for (const statement of statements) {
        const result = await client.query(statement.text, statement.values as never[]);
        results.push(result.rows as Rows);
      }
      await client.query("COMMIT");
      return results;
    } catch (error) {
      if (connected) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve the original query/transaction error.
        }
      }
      throw error;
    } finally {
      if (connected) await client.end();
    }
  };

  return sql;
}

/**
 * Run a tenant-owned query inside one PostgreSQL transaction with the RLS
 * tenant context set transaction-locally. All statements in the transaction
 * share one PostgreSQL client, and the context is cleared automatically at
 * commit/rollback.
 */
export async function tenantQuery<T>(
  sql: SqlTag,
  tenantId: number,
  statement: SqlQuery,
): Promise<T[]> {
  const results = await sql.transaction([
    sql`SELECT set_config('app.current_tenant_id', ${String(tenantId)}, true)`,
    statement,
  ]);
  return (results[1] ?? []) as T[];
}
