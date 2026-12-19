import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, inject } from "vitest";
import { templateDatabase } from "./postgres.global.ts";

export type TestDatabase = { url: string; pool: pg.Pool };

const idleConnectionKeptForMilliseconds = 1_000;

const openPools: pg.Pool[] = [];
const closingPools = new WeakMap<pg.Pool, Promise<void>>();

export function closePool(pool: pg.Pool): Promise<void> {
  const closing = closingPools.get(pool);
  if (closing) return closing;
  const closed = pool.end();
  closingPools.set(pool, closed);
  return closed;
}

afterAll(async () => {
  await Promise.all(openPools.splice(0).map(closePool));
});

export async function createDatabase(
  from: "migrated" | "empty" = "migrated",
  options?: string,
): Promise<TestDatabase> {
  const adminUrl = inject("postgresAdminUrl");
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const template = from === "migrated" ? templateDatabase : "template0";
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
  } finally {
    await admin.end();
  }
  const url = adminUrl.replace(/\/postgres$/, `/${name}`);
  const pool = new pg.Pool({
    connectionString: url,
    idleTimeoutMillis: idleConnectionKeptForMilliseconds,
    options,
    application_name: (expect.getState().testPath ?? "?")
      .split("/")
      .slice(-1)[0]
      ?.slice(0, 60),
  });
  openPools.push(pool);
  return { url, pool };
}
