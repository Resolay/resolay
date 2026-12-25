import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebhookWithSecret } from "@resolay/schema";
import pg from "pg";
import { expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { dispatchOnce, startDispatcher } from "../src/events/dispatcher.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import { startPruningIdleBuckets } from "../src/http/rate-limit.ts";
import { appFor, dispatcherFor, publicUrl, send } from "./client.ts";
import { createDatabase } from "./database.ts";
import { setUpWorkspace, type Workspace } from "./fixtures.ts";

const marker = "recognizable-value";
const stackFrame = /\n {4}at .+:\d+:\d+/;

function capturedStderr(): () => string {
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  onTestFinished(() => write.mockRestore());
  return () => write.mock.calls.map(([chunk]) => String(chunk)).join("");
}

async function createWebhook({ app, admin }: Workspace, url: string) {
  const created = await send(app, "POST", "/api/v1/webhooks", {
    as: admin,
    body: { resource: "workspace", url },
  });
  return WebhookWithSecret.parse(created.body);
}

test("a route whose query fails logs the statement, code, constraint and stack without the values, and answers 500", async () => {
  const { app, admin, pool } = await setUpWorkspace();
  await pool.query(
    "ALTER TABLE label ADD CONSTRAINT refuse_labels CHECK (false) NOT VALID",
  );
  const stderr = capturedStderr();
  const sent = await send(app, "POST", "/api/v1/labels", {
    as: admin,
    body: { name: marker, color: "#336699" },
  });
  expect(sent.status).toBe(500);
  expect(sent.body).toMatchObject({ type: "urn:resolay:problem:internal" });
  expect(stderr()).toMatch(/Failed query: insert into "label" .*\$1/);
  expect(stderr()).toContain("\ncode: 23514\nconstraint: refuse_labels\n");
  expect(stderr()).toMatch(stackFrame);
  expect(stderr()).not.toContain(marker);
});

test("a route that fails outside a query logs the error's own stack", async () => {
  const app = appFor(await createDatabase());
  const error = new Error(marker);
  app.get("/failing", () => {
    throw error;
  });
  const stderr = capturedStderr();
  expect((await app.request("/failing")).status).toBe(500);
  expect(stderr()).toBe(`${error.stack}\n`);
});

test("a query that cannot reach the database logs why", async () => {
  const pool = new pg.Pool({
    connectionString: "postgres://nobody@127.0.0.1:1/none",
  });
  const stderr = capturedStderr();
  expect((await appFor({ pool }).request("/api/v1/instance")).status).toBe(500);
  expect(stderr()).toContain(
    "\ncause: Error: connect ECONNREFUSED 127.0.0.1:1\ncode: ECONNREFUSED\n",
  );
});

test("rate limit pruning logs a failed query without its values", async () => {
  const { pool } = await createDatabase();
  await pool.query("ALTER TABLE rate_limit_bucket RENAME TO moved");
  const stderr = capturedStderr();
  const stop = startPruningIdleBuckets(
    database(pool),
    () => new Date("2001-02-03T04:05:06.789Z"),
    { intervalMs: 20, batch: 2 },
  );
  onTestFinished(stop);
  await expect.poll(stderr).toContain("rate limit pruning: Failed query: ");
  expect(stderr()).toContain("\ncode: 42P01\n");
  expect(stderr()).toMatch(stackFrame);
  expect(stderr()).not.toContain("2001-02-03");
});

test("the dispatcher loop logs a failed query without its values", async () => {
  const workspace = await setUpWorkspace();
  const { id } = await createWebhook(workspace, "http://127.0.0.1:1/");
  await workspace.pool.query(
    "ALTER TABLE webhook_delivery ADD CONSTRAINT refuse_deliveries CHECK (false) NOT VALID",
  );
  const stderr = capturedStderr();
  const stop = await startDispatcher(workspace.pool, dispatcherFor(workspace));
  onTestFinished(stop);
  await send(workspace.app, "POST", "/api/v1/labels", {
    as: workspace.admin,
    body: { name: "Bug", color: "#336699" },
  });
  await expect.poll(stderr).toContain("dispatcher: Failed query: ");
  expect(stderr()).toContain("\ncode: 23514\nconstraint: refuse_deliveries\n");
  expect(stderr()).toMatch(stackFrame);
  expect(stderr()).not.toContain(id);
});

test("a webhook delivery logs a failed query without a value that PostgreSQL quotes in its message", async () => {
  const workspace = await setUpWorkspace();
  const { id } = await createWebhook(workspace, "http://127.0.0.1:1/");
  await workspace.pool.query(`
    CREATE FUNCTION read_error_as_number() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      IF NEW.last_error = 'egress-blocked' THEN
        PERFORM NEW.last_error::integer;
      END IF;
      RETURN NEW;
    END $body$;
    CREATE TRIGGER read_error_as_number BEFORE UPDATE ON webhook_delivery
      FOR EACH ROW EXECUTE FUNCTION read_error_as_number();`);
  await send(workspace.app, "POST", `/api/v1/webhooks/${id}/ping`, {
    as: workspace.admin,
  });
  const stderr = capturedStderr();
  await dispatchOnce(dispatcherFor(workspace, parseEgressAllow(undefined)));
  expect(stderr()).toMatch(
    /dispatcher: webhook \S+, event \d+: Failed query: update "webhook_delivery" .*\$1/,
  );
  expect(stderr()).toContain("\ncode: 22P02\n");
  expect(stderr()).toMatch(stackFrame);
  expect(stderr()).not.toContain("egress-blocked");
});

test("a command that ends on a failed query prints it without its values and exits with 1", {
  timeout: 20_000,
}, async () => {
  const { pool, url } = await createDatabase();
  await pool.query(
    "ALTER TABLE app_user ADD CONSTRAINT refuse_users CHECK (false) NOT VALID",
  );
  const ran = spawnSync(
    process.execPath,
    [
      "--conditions=@resolay/source",
      fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
      ...["admin", "create", "--handle", "ada"],
      ...["--email", `${marker}@example.com`],
    ],
    {
      encoding: "utf8",
      env: {
        DATABASE_URL: url,
        RESOLAY_PUBLIC_URL: publicUrl.href,
        RESOLAY_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
      },
    },
  );
  expect(ran.status).toBe(1);
  expect(ran.stderr).toMatch(/Failed query: insert into "app_user" .*\$1/);
  expect(ran.stderr).toContain("\ncode: 23514\nconstraint: refuse_users\n");
  expect(ran.stderr).toMatch(stackFrame);
  expect(ran.stderr).not.toContain(marker);
});
