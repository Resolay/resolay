import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type pg from "pg";
import { z } from "zod";

const migrationsFolder = fileURLToPath(
  new URL("../../drizzle", import.meta.url),
);

const migrationLockKey = 0x7265736f6c6179n;

const Journal = z.object({
  entries: z.array(z.object({ when: z.number(), tag: z.string() })),
});

function journalEntries(): z.infer<typeof Journal>["entries"] {
  return Journal.parse(
    JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")),
  ).entries;
}

export async function migrateUnderLock(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [migrationLockKey]);
    try {
      await migrate(drizzle({ client }), { migrationsFolder });
      const invalid = await client.query(
        "SELECT FROM pg_index WHERE indexrelid = to_regclass('task_status_priority') AND NOT indisvalid",
      );
      if (invalid.rowCount)
        await client.query("DROP INDEX CONCURRENTLY task_status_priority");
      await client.query(
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS task_status_priority ON task (status_id, (CASE WHEN priority = 0 THEN 5 ELSE priority END), id) WHERE archived_at IS NULL",
      );
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [migrationLockKey]);
    }
  } finally {
    client.release();
  }
}

async function lastAppliedMigration(pool: pg.Pool): Promise<number> {
  const table = await pool.query<{ exists: boolean }>(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists",
  );
  if (!table.rows[0]?.exists) return Number.NEGATIVE_INFINITY;
  const { rows } = await pool.query<{ applied: string | null }>(
    "SELECT max(created_at)::text AS applied FROM drizzle.__drizzle_migrations",
  );
  return Number(rows[0]?.applied ?? Number.NEGATIVE_INFINITY);
}

export async function pendingMigrations(pool: pg.Pool): Promise<string[]> {
  const lastApplied = await lastAppliedMigration(pool);
  return journalEntries()
    .filter((entry) => entry.when > lastApplied)
    .map((entry) => entry.tag);
}
