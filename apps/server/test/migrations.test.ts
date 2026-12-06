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

test("the task identity migration reserves every existing project key, registers every existing task number, and gives listed blockers and children their project", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, { migrationsFolder: migrationsUpTo("0006_task_graph") });
  const {
    rows: [creator],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('system', 'system', 'System') RETURNING id",
  );
  const {
    rows: [project],
  } = await pool.query<{ id: string }>(
    "INSERT INTO project (key, name, next_number) VALUES ('ENG', 'Eng', 3) RETURNING id",
  );
  const {
    rows: [status],
  } = await pool.query<{ id: string }>(
    "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Backlog', 'backlog', '#bec2c8', 0) RETURNING id",
    [project?.id],
  );
  const { rows: tasks } = await pool.query<{ id: string }>(
    "INSERT INTO task (project_id, number, title, status_id, creator_id) VALUES ($1, 1, 'One', $2, $3), ($1, 2, 'Two', $2, $3) RETURNING id",
    [project?.id, status?.id, creator?.id],
  );
  const listed = (index: number) => ({
    id: tasks[index]?.id,
    identifier: `ENG-${index + 1}`,
    statusType: "completed",
  });
  await pool.query(
    `INSERT INTO event (seq, type, actor_id, actor_kind, subject_type, subject_id, task_id, project_id, data) VALUES
     (1, 'task.unblocked', $1, 'system', 'task', $2, $2, $3, $4),
     (2, 'task.children_resolved', $1, 'system', 'task', $2, $2, $3, $5)`,
    [
      creator?.id,
      tasks[0]?.id,
      project?.id,
      JSON.stringify({ blockers: [listed(1), listed(0)] }),
      JSON.stringify({ children: [listed(1)] }),
    ],
  );

  await migrate(db, { migrationsFolder });

  const events = await pool.query("SELECT data FROM event ORDER BY seq");
  const withProject = (index: number) => ({
    ...listed(index),
    projectId: project?.id,
  });
  expect(events.rows.map((row) => row.data)).toEqual([
    { blockers: [withProject(1), withProject(0)] },
    { children: [withProject(1)] },
  ]);

  const keys = await pool.query("SELECT key, project_id FROM project_key");
  expect(keys.rows).toEqual([{ key: "ENG", project_id: project?.id }]);
  const places = await pool.query(
    "SELECT number, task_id FROM task_alias ORDER BY number",
  );
  expect(places.rows).toEqual([
    { number: 1, task_id: tasks[0]?.id },
    { number: 2, task_id: tasks[1]?.id },
  ]);
});
