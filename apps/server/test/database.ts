import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { aroundAll, aroundEach, inject } from "vitest";
import { templateDatabase } from "./postgres.global.ts";

export type TestDatabase = { url: string; pool: pg.Pool };

type DatabaseScope = { pools: pg.Pool[]; closed: boolean };

const databaseScope = new AsyncLocalStorage<DatabaseScope>();

async function withDatabasePools(run: () => Promise<void>): Promise<void> {
  const scope: DatabaseScope = { pools: [], closed: false };
  try {
    await databaseScope.run(scope, run);
  } finally {
    scope.closed = true;
    await Promise.all(
      scope.pools.flatMap((pool) => (pool.ended ? [] : [pool.end()])),
    );
  }
}

aroundAll(withDatabasePools);
aroundEach(withDatabasePools);

export async function createDatabase(
  from: "migrated" | "empty" = "migrated",
): Promise<TestDatabase> {
  const scope = databaseScope.getStore();
  if (!scope || scope.closed) {
    throw new Error("createDatabase requires an active test or suite hook");
  }
  const adminUrl = inject("postgresAdminUrl");
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  const url = adminUrl.replace(/\/postgres$/, `/${name}`);
  const pool = new pg.Pool({ connectionString: url });
  scope.pools.push(pool);
  const admin = new pg.Client({ connectionString: adminUrl });
  try {
    await admin.connect();
    const template = from === "migrated" ? templateDatabase : "template0";
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
  } finally {
    await admin.end();
  }
  if (scope.closed) throw new Error("Database scope closed during creation");
  return { url, pool };
}
