import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, aroundEach, inject } from "vitest";
import {
  connectionsPerTestPool,
  connectionsPerWorker,
} from "./connection-budget.ts";
import { templateDatabase } from "./postgres.global.ts";

export type TestDatabase = { url: string; pool: pg.Pool };

const idleConnectionLifetimeMs = 500;
const connectionsPerDatabaseCreation = 1;

type PoolScope = { cleanups: Array<() => Promise<void>>; closed: boolean };
const filePoolScope: PoolScope = { cleanups: [], closed: false };
const testPoolScope = new AsyncLocalStorage<PoolScope>();

async function closePools(scope: PoolScope) {
  scope.closed = true;
  await Promise.all(scope.cleanups.splice(0).map((close) => close()));
}

aroundEach(async (runTest) => {
  const scope: PoolScope = { cleanups: [], closed: false };
  try {
    await testPoolScope.run(scope, runTest);
  } finally {
    await closePools(scope);
  }
});

afterAll(() => closePools(filePoolScope));

let reservedWorkerConnections = 0;

function reserveTestConnections(connections: number): () => void {
  if (reservedWorkerConnections + connections > connectionsPerWorker) {
    throw new Error(
      `Request for ${connections} connections exceeds the test connection budget of ${connectionsPerWorker} per worker (${reservedWorkerConnections} already reserved)`,
    );
  }
  reservedWorkerConnections += connections;
  return () => {
    reservedWorkerConnections -= connections;
  };
}

export async function withTestConnections<T>(
  connections: number,
  run: () => Promise<T>,
): Promise<T> {
  const release = reserveTestConnections(connections);
  try {
    return await run();
  } finally {
    release();
  }
}

export function createTestPool(
  url: string,
  options?: Pick<
    pg.PoolConfig,
    "connectionTimeoutMillis" | "idleTimeoutMillis" | "max" | "options"
  >,
): pg.Pool {
  const scope = testPoolScope.getStore() ?? filePoolScope;
  if (scope.closed)
    throw new Error("Cannot open a pool after its test scope closes");
  const pool = new pg.Pool({
    connectionString: url,
    idleTimeoutMillis: idleConnectionLifetimeMs,
    max: connectionsPerTestPool,
    ...options,
  });
  const releaseConnections = reserveTestConnections(pool.options.max);
  const pendingDisconnects = new Set<Promise<void>>();
  pool.on("connect", (client: pg.PoolClient) => {
    const disconnected = new Promise<void>((resolve) =>
      client.once("end", resolve),
    );
    pendingDisconnects.add(disconnected);
    void disconnected.then(() => pendingDisconnects.delete(disconnected));
  });
  scope.cleanups.push(async () => {
    await pool.end();
    await Promise.all(pendingDisconnects);
    releaseConnections();
  });
  return pool;
}

export async function createDatabase(
  from: "migrated" | "empty" = "migrated",
  options?: string,
): Promise<TestDatabase> {
  const adminUrl = inject("postgresAdminUrl");
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  const url = adminUrl.replace(/\/postgres$/, `/${name}`);
  await withTestConnections(connectionsPerDatabaseCreation, async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    try {
      await admin.connect();
      const template = from === "migrated" ? templateDatabase : "template0";
      await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
    } finally {
      await admin.end();
    }
  });
  return { url, pool: createTestPool(url, { options }) };
}
