import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, inject } from "vitest";
import { templateDatabase } from "./postgres.global.ts";

export type TestDatabase = { url: string; pool: pg.Pool };

const openPools: pg.Pool[] = [];
afterAll(async () => {
  await Promise.all(
    openPools.splice(0).flatMap((pool) => (pool.ended ? [] : [pool.end()])),
  );
});

export async function createDatabase(
  from: "migrated" | "empty" = "migrated",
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
    application_name: (expect.getState().testPath ?? "?")
      .split("/")
      .slice(-1)[0]
      ?.slice(0, 60),
  });
  openPools.push(pool);
  return { url, pool };
}
