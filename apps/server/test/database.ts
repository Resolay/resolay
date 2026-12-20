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

const idleConnectionKeptForMilliseconds = 1_000;
const connectionsPerDatabaseCreation = 1;

type PoolScope = { pools: pg.Pool[]; closed: boolean };
const filePoolScope: PoolScope = { pools: [], closed: false };
const testPoolScope = new AsyncLocalStorage<PoolScope>();
const poolConnectionCleanups = new WeakMap<pg.Pool, () => Promise<void>>();
const closingPools = new WeakMap<pg.Pool, Promise<void>>();

export function closePool(pool: pg.Pool): Promise<void> {
  const closing = closingPools.get(pool);
  if (closing) return closing;
  const closed = pool.end().then(poolConnectionCleanups.get(pool));
  closingPools.set(pool, closed);
  return closed;
}

async function closePools(scope: PoolScope) {
  scope.closed = true;
  await Promise.all(scope.pools.splice(0).map(closePool));
}

aroundEach(async (runTest) => {
  const scope: PoolScope = { pools: [], closed: false };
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
    idleTimeoutMillis: idleConnectionKeptForMilliseconds,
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
  poolConnectionCleanups.set(pool, async () => {
    await Promise.all(pendingDisconnects);
    releaseConnections();
  });
  scope.pools.push(pool);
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
