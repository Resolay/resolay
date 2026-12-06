import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, test } from "vitest";
import { createDatabase } from "./database.ts";

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

function migrationsUpTo(lastTag: string): string {
  const folder = mkdtempSync(join(tmpdir(), "resolay-migrations-"));
  cpSync(migrationsFolder, folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: { tag: string }[];
  };
  const last = journal.entries.findIndex((entry) => entry.tag === lastTag);
  expect(last).toBeGreaterThanOrEqual(0);
  journal.entries = journal.entries.slice(0, last + 1);
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

test("the projects migration gives every stored webhook filter an empty projectIds", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0003_single_sign_on"),
  });
  const {
    rows: [owner],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('system', 'system', 'System') RETURNING id",
  );
  await pool.query(
    `INSERT INTO webhook_subscription (owner_id, url, filter, signing_secret, fanout_seq)
     VALUES ($1, 'https://hooks.example.test/', '{"types": ["actor.*"]}', '\\x00', 0)`,
    [owner?.id],
  );

  await migrate(db, { migrationsFolder });

  const { rows } = await pool.query<{ filter: unknown }>(
    "SELECT filter FROM webhook_subscription",
  );
  expect(rows).toEqual([{ filter: { types: ["actor.*"], projectIds: [] } }]);
});
