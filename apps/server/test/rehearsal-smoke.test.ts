import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { newVapidKeys } from "../src/push/vapid.ts";
import { parseSecretKey } from "../src/secret-box.ts";
import { createDatabase, type TestDatabase } from "./database.ts";
import {
  setUpWorkspace,
  turnPasswordSignInOff,
  type Workspace,
} from "./fixtures.ts";

const program = fileURLToPath(
  new URL("../src/rehearsal/smoke.ts", import.meta.url),
);

function start(stage: string, url: string, run: string | undefined) {
  const child = spawn(
    process.execPath,
    ["--conditions=@resolay/source", program, stage],
    {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        DATABASE_URL: url,
        ...(run === undefined ? {} : { RESOLAY_REHEARSAL_RUN: run }),
      },
    },
  );
  const ended = Promise.all([
    once(child, "exit"),
    text(child.stdout),
    text(child.stderr),
  ]).then(([[status], stdout, stderr]) => ({
    status,
    output: stdout + stderr,
  }));
  return { child, ended };
}

const smoke = (stage: string, url: string, run?: string) =>
  start(stage, url, run).ended;

async function mark({ pool }: TestDatabase, ...runs: string[]) {
  await pool.query("CREATE SCHEMA rehearsal");
  await pool.query("CREATE TABLE rehearsal.marker (run_id text NOT NULL)");
  await pool.query("INSERT INTO rehearsal.marker SELECT unnest($1::text[])", [
    runs,
  ]);
}

async function markedWorkspace(): Promise<{
  workspace: Workspace;
  run: string;
}> {
  const workspace = await setUpWorkspace();
  const run = randomUUID();
  await mark(workspace, run);
  return { workspace, run };
}

async function contentsOf({ pool }: TestDatabase) {
  const { rows } = await pool.query<{ name: string }>(
    "SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1",
  );
  const contents: Record<string, unknown> = {};
  for (const { name } of rows) {
    const { rows: found } = await pool.query(
      `SELECT count(*), md5(string_agg(t::text, ',' ORDER BY t::text)) AS hash FROM ${name} t`,
    );
    contents[name] = found[0];
  }
  return contents;
}

async function revisions({ pool }: TestDatabase) {
  const { rows } = await pool.query(
    "SELECT task.description AS task, outcome.description AS project FROM task JOIN outcome ON outcome.id = task.outcome_id ORDER BY task.created_at",
  );
  return rows;
}

const passed = { status: 0, output: "" };
const failedAt = (step: string) => ({
  status: 1,
  output: `rehearsal smoke: ${step} failed\n`,
});
const at = (revision: number) => ({
  task: `Revision ${revision}`,
  project: `Revision ${revision}`,
});

describe("the rehearsal smoke program", { timeout: 300_000 }, () => {
  test("carries its data on, also from a stage that stopped halfway, with password sign-in off and values sealed with another key, and refuses missing and other values", async () => {
    const { workspace, run } = await markedWorkspace();
    await turnPasswordSignInOff(workspace);
    const otherKey = parseSecretKey(randomBytes(32).toString("base64"));
    if (!otherKey) throw new Error("No key");
    const sealed = newVapidKeys(otherKey);
    await workspace.pool.query(
      "INSERT INTO push_vapid (public_key, private_key) VALUES ($1, $2)",
      [sealed.publicKey, sealed.privateKey],
    );

    expect(await smoke("carried", workspace.url, run)).toEqual(
      failedAt("sign-in"),
    );
    expect(await smoke("write", workspace.url, run)).toEqual(passed);
    expect(await smoke("write", workspace.url, run)).toEqual(passed);
    expect(await revisions(workspace)).toEqual([at(2), at(2)]);

    await workspace.pool.query(
      "UPDATE outcome SET description = 'Revision 3', state = 'backlog' WHERE id = (SELECT outcome_id FROM task ORDER BY created_at DESC LIMIT 1)",
    );
    expect(await smoke("carried", workspace.url, run)).toEqual(passed);
    expect(await revisions(workspace)).toEqual([at(2), at(4)]);

    await workspace.pool.query(
      `WITH added AS (
        INSERT INTO outcome (id, name, description, lead_team_id)
        SELECT gen_random_uuid(), name, 'Revision 1', lead_team_id FROM outcome LIMIT 1
        RETURNING id, lead_team_id
      ) INSERT INTO outcome_team (outcome_id, team_id) SELECT id, lead_team_id FROM added`,
    );
    expect(await smoke("carried", workspace.url, run)).toEqual(passed);
    expect(await revisions(workspace)).toEqual([at(2), at(5)]);

    await workspace.pool.query("UPDATE task SET title = 'Another title'");
    expect(await smoke("carried", workspace.url, run)).toEqual(
      failedAt("carried"),
    );
  });

  test("without this run's mark it fails and changes nothing", async () => {
    const workspace = await setUpWorkspace();
    const before = await contentsOf(workspace);
    const withoutTable = await Promise.all([
      smoke("write", workspace.url, "this-run"),
      smoke("carried", workspace.url, "this-run"),
    ]);

    await mark(workspace, "another-run", "");
    const withoutTheValue = await Promise.all([
      smoke("write", workspace.url, "this-run"),
      smoke("write", workspace.url, ""),
      smoke("write", workspace.url),
    ]);

    expect([...withoutTable, ...withoutTheValue]).toEqual(
      Array(5).fill(failedAt("guard")),
    );
    expect(await contentsOf(workspace)).toEqual({
      ...before,
      "rehearsal.marker": expect.anything(),
    });
  });

  test("names only the step when the server does not start", async () => {
    const empty = await createDatabase("empty");
    await mark(empty, "this-run");
    await empty.pool.query("CREATE TABLE workspace (id int)");

    expect(await smoke("write", empty.url, "this-run")).toEqual(
      failedAt("start"),
    );
  });

  test("a signal stops the server and every command", async () => {
    const { workspace, run } = await markedWorkspace();
    const lock = await workspace.pool.connect();
    try {
      await lock.query("BEGIN; LOCK TABLE sign_in_link");
      const { child, ended } = start("write", workspace.url, run);
      await expect
        .poll(
          async () => {
            const { rows } = await lock.query(
              "SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'sign_in_link'::regclass",
            );
            return rows.length;
          },
          { timeout: 60_000 },
        )
        .toBe(1);

      child.kill("SIGTERM");

      expect(await ended).toEqual(failedAt("sign-in"));
      await expect
        .poll(() => {
          try {
            return process.kill(-Number(child.pid), 0);
          } catch {
            return false;
          }
        })
        .toBe(false);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
  });
});
