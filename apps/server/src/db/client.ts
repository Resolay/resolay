import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";
import * as schema from "./schema.ts";

export type Database = NodePgDatabase<typeof schema> & { $client: pg.Pool };
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type Queryable = Database | Transaction;

export const readSnapshot = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

export function database(pool: pg.Pool): Database {
  const db = drizzle({ client: pool, schema, casing: "snake_case" });
  const connections = new WeakMap<pg.PoolClient, Connection>();
  db.transaction = async (work, config) => {
    const client = await pool.connect();
    try {
      const connection =
        connections.get(client) ??
        drizzle({ client, schema, casing: "snake_case" });
      connections.set(client, connection);
      return await connection.transaction(work, config);
    } finally {
      client.release();
    }
  };
  return db;
}

export async function transactOnWatchedConnection<Result>(
  db: Database,
  work: (tx: Transaction, connectionLost: AbortSignal) => Promise<Result>,
): Promise<Result> {
  return onWatchedConnection(db, (connection, lost) =>
    connection.transaction((tx) => work(tx, lost)),
  );
}

export type Connection = NodePgDatabase<typeof schema>;

export async function onWatchedConnection<Result>(
  db: Database,
  work: (
    connection: Connection,
    connectionLost: AbortSignal,
  ) => Promise<Result>,
): Promise<Result> {
  const client = await db.$client.connect();
  const lost = new AbortController();
  const abort = (error: Error) => lost.abort(error);
  client.on("error", abort);
  let completed = false;
  try {
    const result = await work(
      drizzle({ client, schema, casing: "snake_case" }),
      lost.signal,
    );
    completed = true;
    return result;
  } finally {
    client.off("error", abort);
    client.release(!completed || lost.signal.aborted);
  }
}

export function one<Row>(rows: readonly Row[]): Row {
  const [row] = rows;
  if (row === undefined || rows.length > 1) {
    throw new Error(`Expected exactly one row, got ${rows.length}`);
  }
  return row;
}

const transactionConflictCodes = new Set<unknown>(["40P01", "40001"]);

function sqlStateOf(error: unknown): unknown {
  const cause =
    error instanceof Error && "cause" in error ? error.cause : error;
  return typeof cause === "object" && cause !== null && "code" in cause
    ? cause.code
    : undefined;
}

export function isTransactionConflict(error: unknown): boolean {
  return transactionConflictCodes.has(sqlStateOf(error));
}

export function isUnstorableText(error: unknown): boolean {
  return sqlStateOf(error) === "22021";
}

export function isUniqueViolation(error: unknown, constraint: string): boolean {
  const cause =
    error instanceof Error && "cause" in error ? error.cause : error;
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "23505" &&
    "constraint" in cause &&
    cause.constraint === constraint
  );
}
