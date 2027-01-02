import { spawn } from "node:child_process";
import { once } from "node:events";
import { Agent, createServer, request } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { pollIntervalMs, startDispatcher } from "../src/events/dispatcher.ts";
import { dispatcherFor, publicUrl, send, type TestApp } from "./client.ts";
import { createDatabase, createTestPool } from "./database.ts";
import {
  addAgent,
  createProject,
  personalToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { heldTransaction, untilWaitingOnALock } from "./held-locks.ts";
import {
  deviceOf,
  instanceKey,
  pushPerson,
  pushWorkspace,
  register,
  registration,
  rowCount,
} from "./push-fixtures.ts";
import { startReceiver } from "./receiver.ts";
import { newTask, refused } from "./task-fixtures.ts";

const serverName = "server-under-test";

async function unusedPort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

async function startServer({ url }: Workspace) {
  const port = await unusedPort();
  const child = spawn(
    process.execPath,
    [
      "--conditions=@resolay/source",
      fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
      "serve",
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        DATABASE_URL: url,
        PGAPPNAME: serverName,
        PORT: String(port),
        RESOLAY_PUBLIC_URL: publicUrl.href,
        RESOLAY_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
        RESOLAY_EGRESS_ALLOW: "127.0.0.1",
      },
    },
  );
  const exited = once(child, "exit");
  onTestFinished(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  await vi.waitFor(() => expect(stdout).toContain("Listening on port"), 15_000);
  const app = {
    request: (path: string, init: RequestInit) =>
      fetch(`http://127.0.0.1:${port}${path}`, init),
  } as TestApp;
  return {
    app,
    port,
    exitCode: () => child.exitCode,
    stderr: () => stderr,
    terminate: () => {
      child.kill("SIGTERM");
      return exited;
    },
  };
}

function onOneConnection(port: number) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  onTestFinished(() => agent.destroy());
  return {
    request: async (path: string, { method, headers, body }: RequestInit) => {
      const asked = request({
        agent,
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: Object.fromEntries(new Headers(headers)),
      });
      asked.end(body);
      const [answer] = await once(asked, "response");
      return new Response(await text(answer), {
        status: answer.statusCode,
        headers: { connection: String(answer.headers.connection) },
      });
    },
  } as TestApp;
}

async function partOfARequest({
  app,
  port,
}: Awaited<ReturnType<typeof startServer>>) {
  const socket = connect(port, "127.0.0.1");
  onTestFinished(() => void socket.destroy());
  await once(socket, "connect");
  await new Promise((sent) => socket.write("GET /readyz HTTP/1.1\r\n", sent));
  await app.request("/readyz", {});
  return socket;
}

async function lockTable(workspace: Workspace, table: string) {
  const lock = await heldTransaction(workspace);
  await lock.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
  return {
    release: () => lock.end("ROLLBACK"),
    holds: (waiter: Promise<unknown>) =>
      untilWaitingOnALock(workspace, {
        waiters: [waiter],
        blockedBy: lock.pid,
      }),
  };
}

async function beginStop(server: Awaited<ReturnType<typeof startServer>>) {
  const exited = server.terminate();
  await expect
    .poll(() =>
      fetch(`http://127.0.0.1:${server.port}/readyz`).then(
        () => "answered",
        () => "refused",
      ),
    )
    .toBe("refused");
  return { exited };
}

const isListening = `application_name = '${serverName}' AND query LIKE 'LISTEN %'`;

async function backends({ pool }: Workspace, condition: string) {
  const { rows } = await pool.query<{ pid: number }>(
    `SELECT pid FROM pg_stat_activity
     WHERE datname = current_database() AND ${condition}`,
  );
  return rows.map(({ pid }) => pid);
}

async function terminate({ pool }: Workspace, pids: number[]) {
  await pool.query("SELECT pg_terminate_backend(unnest($1::int[]))", [pids]);
}

function createLabel(app: TestApp, { admin }: Workspace, name: string) {
  return send(app, "POST", "/api/v1/labels", {
    as: admin,
    body: { name, color: "#336699" },
  });
}

describe("a running server", { timeout: 40_000 }, () => {
  test("answers, listens and delivers after its idle connections end", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: { resource: "workspace", url: receiver.url },
    });
    const server = await startServer(workspace);

    const logged = async () => {
      await server.app.request("/readyz");
      await workspace.pool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = current_database() AND state = 'idle'
           AND application_name = '${serverName}'`,
      );
      return server.stderr();
    };
    await expect
      .poll(logged, { timeout: 15_000 })
      .toMatch(/^database connection: error: terminating connection .*$/m);
    await expect
      .poll(server.stderr)
      .toMatch(/^dispatcher listener: error: terminating connection .*$/m);
    expect(server.stderr()).not.toContain(workspace.url);

    await expect
      .poll(
        async () => (await createLabel(server.app, workspace, "Bug")).status,
      )
      .toBe(201);
    await expect
      .poll(() => receiver.received.map(({ body }) => body), {
        timeout: 15_000,
      })
      .toContainEqual(expect.stringContaining('"label.created"'));
    await expect
      .poll(() => backends(workspace, isListening), { timeout: 15_000 })
      .toHaveLength(1);
    expect(server.exitCode()).toBeNull();
  });

  test("refuses a push endpoint on an address that its RESOLAY_EGRESS_ALLOW lists", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const server = await startServer(workspace);
    const laptop = deviceOf(workspace.pushService, "laptop");
    const endpoint = laptop.endpoint.replace("http:", "https:");
    const sent = await register(
      { ...workspace, app: server.app },
      ada.credentials,
      registration({ ...laptop, endpoint }, await instanceKey(workspace)),
    );
    refused(sent, "egress-blocked");
    expect(await rowCount(workspace, "push_subscription")).toBe(0);
  });

  test("fails only the request whose transaction loses its connection", async () => {
    const workspace = await setUpWorkspace();
    const server = await startServer(workspace);
    const lock = await heldTransaction(workspace);
    await lock.query("LOCK TABLE label IN ACCESS EXCLUSIVE MODE");
    const interrupted = createLabel(server.app, workspace, "Lost");
    const waiting = await vi.waitFor(async () => {
      const pids = await backends(
        workspace,
        `${lock.pid} = ANY(pg_blocking_pids(pid))`,
      );
      expect(pids).toHaveLength(1);
      return pids;
    });

    await terminate(workspace, waiting);
    expect((await interrupted).status).toBe(500);
    await lock.end("ROLLBACK");

    expect((await createLabel(server.app, workspace, "Bug")).status).toBe(201);
    expect(server.exitCode()).toBeNull();
  });

  test("a stop finishes the request in progress and ends its connection with the next answer", async () => {
    const workspace = await setUpWorkspace();
    const server = await startServer(workspace);
    const client = onOneConnection(server.port);
    const labels = await lockTable(workspace, "label");
    const inProgress = createLabel(client, workspace, "Last");
    await labels.holds(inProgress);

    const { exited } = await beginStop(server);
    await labels.release();

    expect((await inProgress).status).toBe(201);
    const next = await client.request("/readyz", {});
    expect(next.headers.get("connection")).toBe("close");
    expect(await exited).toEqual([0, null]);
  });

  test("a stop leaves a large answer to a slow reader whole when another request finishes", async () => {
    const workspace = await setUpWorkspace();
    const { admin, pool } = workspace;
    const team = await createProject(workspace, admin, "ENG");
    const task = await newTask(workspace, admin, {
      teamId: team.id,
      title: "Long discussion",
    });
    const agent = await addAgent(workspace, "scribe");
    await pool.query(
      `INSERT INTO comment (task_id, author_id, author_kind, type, body)
       SELECT $1, $2, 'agent', 'agent_progress', repeat('"', 50000)
       FROM generate_series(1, 200)`,
      [task.id, agent.id],
    );
    const { secret } = await personalToken(workspace, admin, ["read"]);
    const server = await startServer(workspace);
    const comments = await lockTable(workspace, "comment");
    const labels = await lockTable(workspace, "label");
    const large = fetch(
      `http://127.0.0.1:${server.port}/api/v1/tasks/${task.id}/comments?limit=200`,
      { headers: { authorization: `Bearer ${secret}` } },
    );
    await comments.holds(large);
    const small = createLabel(server.app, workspace, "Last");
    await labels.holds(small);

    await beginStop(server);
    await comments.release();
    const unread = await large;
    await labels.release();

    expect((await small).status).toBe(201);
    expect(await unread.json()).toHaveProperty("data.length", 200);
  });

  test("a stop ends a connection whose first request never arrives whole", async () => {
    const workspace = await setUpWorkspace();
    const server = await startServer(workspace);
    const labels = await lockTable(workspace, "label");
    const inProgress = createLabel(server.app, workspace, "Last");
    await labels.holds(inProgress);
    const unfinished = await partOfARequest(server);
    const ended = once(unfinished, "close");

    await beginStop(server);
    await ended;
    await labels.release();

    expect((await inProgress).status).toBe(201);
    await expect.poll(server.exitCode, { timeout: 15_000 }).toBe(0);
  });

  test("a stop answers a request that was arriving when it began", async () => {
    const workspace = await setUpWorkspace();
    const server = await startServer(workspace);
    const arriving = await partOfARequest(server);

    const { exited } = await beginStop(server);
    arriving.write("Host: localhost\r\n\r\n");

    const answer = await text(arriving);
    expect(answer).toMatch(/^HTTP\/1\.1 200 /);
    expect(answer).toMatch(/^connection: close\r$/im);
    expect(await exited).toEqual([0, null]);
  });
});

test("transactions that cannot begin leave the pool its connections", async () => {
  const { url } = await createDatabase();
  const max = 2;
  const pool = createTestPool(url, { max, connectionTimeoutMillis: 2_000 });
  pool.on("connect", (client) => client.on("error", () => {}));
  const cut = (client: pg.PoolClient) => {
    (client as unknown as pg.Client).connection.stream.destroy();
  };
  const db = database(pool);
  pool.on("acquire", cut);
  for (let attempt = 0; attempt <= max; attempt += 1) {
    await expect(db.transaction(async () => {})).rejects.toThrow(
      "Failed query: begin",
    );
  }
  pool.off("acquire", cut);

  const { rows } = await db.transaction((tx) => tx.execute(sql`SELECT 1 AS x`));
  expect(rows).toEqual([{ x: 1 }]);
});

function answerListen(
  pool: pg.Pool,
  answer: (
    client: pg.PoolClient,
    listen: () => Promise<unknown>,
  ) => Promise<unknown>,
) {
  pool.on("connect", (client) => {
    client.on("error", () => {});
    const query = client.query.bind(client);
    client.query = ((...args: Parameters<typeof query>) => {
      if (!String(args[0]).startsWith("LISTEN ")) return query(...args);
      client.query = query;
      return answer(client, async () => query(...args));
    }) as typeof client.query;
  });
}

const refuse = (client: pg.PoolClient) =>
  client.query("DO $$ BEGIN RAISE 'LISTEN refused'; END $$");

function hurryPolls() {
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  onTestFinished(() => stderr.mockRestore());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
}

test.each([
  {
    failure: "is refused",
    fail: refuse,
  },
  {
    failure: "is answered with the end of its connection",
    fail: (client: pg.PoolClient) =>
      client.query("SELECT pg_terminate_backend(pg_backend_pid())"),
  },
  {
    failure: "loses its connection before an answer",
    fail: (client: pg.PoolClient) => {
      const answer = client.query("SELECT pg_sleep(60)");
      (client as unknown as pg.Client).connection.stream.destroy();
      return answer;
    },
  },
])(
  "a LISTEN that $failure more often than the pool has connections leaves one for a query",
  async ({ fail }) => {
    const workspace = await setUpWorkspace();
    const max = 2;
    const pool = createTestPool(workspace.url, {
      max,
      connectionTimeoutMillis: 2_000,
    });
    let failures = 0;
    answerListen(pool, (client) => {
      failures += 1;
      return fail(client);
    });
    hurryPolls();
    const stop = await startDispatcher(pool, dispatcherFor(workspace));
    onTestFinished(stop);

    await expect
      .poll(
        () => {
          vi.advanceTimersByTime(pollIntervalMs);
          return failures;
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThan(max);
    vi.useRealTimers();
    const { rows } = await pool.query("SELECT 1 AS x");
    expect(rows).toEqual([{ x: 1 }]);
  },
  20_000,
);

test("a late error of a listener that was given back leaves the next one in place", async () => {
  const workspace = await setUpWorkspace();
  const pool = createTestPool(workspace.url);
  const listeners: pg.PoolClient[] = [];
  answerListen(pool, (client, listen) => {
    listeners.push(client);
    return listeners.length === 1 ? refuse(client) : listen();
  });
  hurryPolls();
  onTestFinished(await startDispatcher(pool, dispatcherFor(workspace)));
  await expect
    .poll(() => {
      vi.advanceTimersByTime(pollIntervalMs);
      return listeners.length;
    })
    .toBe(2);

  const givenBack = vi.fn();
  pool.on("release", (_, client) => givenBack(client === listeners[1]));
  pool.on("error", () => {});
  listeners[0]?.emit("error", new Error("late"));
  expect(givenBack).not.toHaveBeenCalledWith(true);
});

test("a connection that ends after the dispatcher stopped is an idle connection of the pool", async () => {
  const workspace = await setUpWorkspace();
  const pool = createTestPool(workspace.url);
  const lost = Promise.withResolvers<Error>();
  pool.on("error", lost.resolve);
  let listener: pg.PoolClient | undefined;
  answerListen(pool, (client, listen) => {
    listener = client;
    return listen();
  });
  const stop = await startDispatcher(pool, dispatcherFor(workspace));
  await stop();

  await terminate(workspace, [
    (listener as unknown as { processID: number }).processID,
  ]);
  expect(await lost.promise).toMatchObject({ code: "57P01" });
});
