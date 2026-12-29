import dns from "node:dns";
import pg from "pg";
import { afterAll, describe, expect, inject, test, vi } from "vitest";
import { runAdminCommand } from "./admin-run.ts";
import {
  clusterMaxConnections,
  connectionsPerTestPool,
  connectionsPerWorker,
} from "./connection-budget.ts";
import {
  ConnectionPermits,
  connectionPermitTimeoutCode,
  workerConnectionPermits,
} from "./connection-permits.ts";
import {
  closePool,
  createDatabase,
  createTestPool,
  poolDrainMs,
  runInTestPoolScope,
  type TestDatabase,
  type TestPool,
} from "./database.ts";
import { stubLookup } from "./dns.ts";

function holdNameLookups() {
  return vi.spyOn(dns, "lookup").mockImplementation(() => {});
}

describe("database fixture lifetime", () => {
  let fixture: TestDatabase;
  let disconnected = false;

  test("a test's database connections are released before file teardown", async () => {
    fixture = await createDatabase();
    using lookup = holdNameLookups();
    const client = await fixture.pool.connect();
    expect(lookup).not.toHaveBeenCalled();
    client.once("end", () => {
      disconnected = true;
    });
    client.release();
    expect(fixture.pool.totalCount).toBe(1);
  });

  afterAll(() => {
    expect(fixture.pool.ended).toBe(true);
    expect(disconnected).toBe(true);
    expect(workerConnectionPermits().held).toBe(0);
  });
});

async function occupyConnections(max: number) {
  const pool = createTestPool(inject("postgresAdminUrl"), {
    idleTimeoutMillis: 0,
    max,
  });
  await Promise.all(Array.from({ length: max }, () => pool.query("SELECT 1")));
  expect(pool.idleCount).toBe(max);
  return pool;
}

test("unused pool capacity does not consume worker connection permits", () => {
  const adminUrl = inject("postgresAdminUrl");
  const pools = Array.from(
    { length: connectionsPerWorker / connectionsPerTestPool + 1 },
    () => createTestPool(adminUrl),
  );
  expect(pools.map((pool) => pool.options.max)).toEqual(
    pools.map(() => connectionsPerTestPool),
  );
  expect(workerConnectionPermits().held).toBe(0);
});

test("a replacement waits for the destroyed client's socket to close when the worker budget is full", async () => {
  const permits = workerConnectionPermits();
  await occupyConnections(connectionsPerWorker - 1);
  const pool = createTestPool(inject("postgresAdminUrl"), { max: 1 });
  const client = await pool.connect();
  const connection = client.connection;
  const disconnect = connection.end.bind(connection);
  vi.spyOn(connection, "end").mockImplementationOnce(() => {});
  client.release(true);
  const replacement = pool.query("SELECT 1 AS value");
  try {
    expect(permits.held).toBe(connectionsPerWorker);
    expect(permits.waiting).toBe(1);
    expect(connection.stream.destroyed).toBe(false);
  } finally {
    disconnect();
    await replacement;
  }
  expect((await replacement).rows).toEqual([{ value: 1 }]);
  expect(permits.held).toBe(connectionsPerWorker);
});

test("a failed startup releases its permit when the socket closes even if the pool never emits connect", async () => {
  const url = inject("postgresAdminUrl").replace(/postgres$/, "absent_db");
  const pool = createTestPool(url);
  const connected = vi.fn();
  pool.on("connect", connected);
  await expect(pool.connect()).rejects.toMatchObject({ code: "3D000" });
  await closePool(pool);
  expect(connected).not.toHaveBeenCalled();
  expect(workerConnectionPermits().held).toBe(0);
});

test("the permit deadline rejects connect and queued queries with a stable code even with fake timers", async () => {
  await occupyConnections(connectionsPerWorker);
  const client = new pg.Client(inject("postgresAdminUrl"));
  vi.useFakeTimers();
  try {
    const results = await Promise.allSettled([
      client.connect(),
      client.query("SELECT 1"),
    ]);
    expect(results).toEqual(
      [0, 1].map(() => ({
        status: "rejected",
        reason: expect.objectContaining({ code: connectionPermitTimeoutCode }),
      })),
    );
    await expect(client.query("SELECT 1")).rejects.toThrow("not queryable");
  } finally {
    try {
      await client.end();
    } finally {
      vi.useRealTimers();
    }
  }
  expect(workerConnectionPermits().waiting).toBe(0);
});

test.each([
  { timing: "immediate", form: "promise" },
  { timing: "immediate", form: "callback" },
  { timing: "queued", form: "promise" },
  { timing: "queued", form: "callback" },
])(
  "$timing cancellation via $form settles queued queries and permits before end completes",
  async ({ timing, form }) => {
    const held = timing === "queued" ? connectionsPerWorker : 0;
    if (held) await occupyConnections(held);
    const permits = workerConnectionPermits();
    const client = new pg.Client(inject("postgresAdminUrl"));
    const onConnect = vi.fn();
    const onEnd = vi.fn();
    const connecting =
      form === "callback"
        ? new Promise<Error>((resolve) => {
            client.connect((...args: [Error]) => {
              onConnect(...args);
              resolve(args[0]);
            });
          })
        : client.connect().catch((error: unknown) => error);
    const querying = client.query("SELECT 1").catch((error: unknown) => error);
    try {
      expect(permits.waiting).toBe(Number(timing === "queued"));
    } finally {
      if (form === "callback") {
        await new Promise<void>((resolve) => {
          client.end((...args) => {
            onEnd(...args);
            resolve();
          });
        });
      } else {
        await client.end();
      }
    }
    expect(permits.waiting).toBe(0);
    expect(permits.held).toBe(held);
    const error = await connecting;
    expect(error).toMatchObject({
      message: "Connection closed before it was ready",
    });
    expect(await querying).toBe(error);
    if (form === "callback") {
      expect(onConnect.mock.calls).toEqual([[error]]);
      expect(onEnd.mock.calls).toEqual([[]]);
    }
    await expect(client.query("SELECT 1")).rejects.toThrow("not queryable");
  },
);

test("the cluster port counts direct and pooled connections through an alternate loopback address", async () => {
  const url = new URL(inject("postgresAdminUrl"));
  expect(url.hostname).toBe("127.0.0.1");
  url.hostname = "database.example.test";
  stubLookup(url.hostname, () => [{ address: "127.0.0.1", family: 4 }]);
  const client = new pg.Client(url.href);
  const pool = createTestPool(url.href);
  const onConnect = vi.fn();
  const permits = workerConnectionPermits();
  try {
    await new Promise<void>((resolve, reject) => {
      client.connect((...args: [Error] | [null, pg.Client]) => {
        onConnect(...args);
        if (args[0]) reject(args[0]);
        else resolve();
      });
    });
    expect(onConnect.mock.calls).toEqual([[null, client]]);
    expect(permits.held).toBe(1);
    await pool.query("SELECT 1");
    expect(permits.held).toBe(2);
  } finally {
    await Promise.all([client.end(), closePool(pool)]);
  }
  expect(permits.held).toBe(0);
});

test("an early pool close is idempotent and frees its permit once the socket disconnects", async () => {
  const pool = createTestPool(inject("postgresAdminUrl"), { max: 1 });
  const client = await pool.connect();
  const closing = closePool(pool);
  try {
    expect(closePool(pool)).toBe(closing);
    expect(workerConnectionPermits().held).toBe(1);
  } finally {
    client.release();
    await closing;
  }
  await closePool(pool);
  expect(workerConnectionPermits().held).toBe(0);
});

test.each([
  { result: "successful", argv: ["rotate-vapid-key"] },
  {
    result: "failing",
    argv: ["reset-password", "--email", "missing@example.test"],
  },
])(
  "a $result admin command holds its permit until its socket closes",
  async ({ result, argv }) => {
    const { url } = await createDatabase();
    let disconnect: (() => void) | undefined;
    const socketClosed = Promise.withResolvers<void>();
    const end = pg.Connection.prototype.end;
    const delayedEnd = vi
      .spyOn(pg.Connection.prototype, "end")
      .mockImplementationOnce(function (this: pg.Connection) {
        this.stream.once("close", socketClosed.resolve);
        disconnect = end.bind(this);
      });
    try {
      const run = runAdminCommand(url, argv);
      if (result === "successful") {
        await expect(run).resolves.toMatch(/VAPID key/);
      } else {
        await expect(run).rejects.toThrow(
          "No user has the email missing@example.test.",
        );
      }
      expect(delayedEnd).toHaveBeenCalledOnce();
      expect(workerConnectionPermits().held).toBe(1);
    } finally {
      delayedEnd.mockRestore();
      if (disconnect) {
        disconnect();
        await socketClosed.promise;
      }
    }
    expect(workerConnectionPermits().held).toBe(0);
  },
);

test("pool drain names its owner, closes sockets and rejects queued checkouts even with fake timers", async () => {
  const socketsClosed = vi.fn();
  const owner = "test with an outstanding checkout";
  let results: PromiseSettledResult<unknown>[] | undefined;
  await expect(
    runInTestPoolScope(owner, async () => {
      const pool = createTestPool(inject("postgresAdminUrl"), { max: 1 });
      const client = await pool.connect();
      client.connection.stream.once("close", socketsClosed);
      const lastCheckout = pool.connect();
      using lookup = holdNameLookups();
      vi.useFakeTimers();
      try {
        results = await Promise.allSettled([lastCheckout, closePool(pool)]);
        expect(lookup).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    }),
  ).rejects.toMatchObject({
    message: `Failed to close pool for "${owner}" (1 checked out, 1 pending)`,
    cause: { message: `Pool drain exceeded ${poolDrainMs} ms` },
  });
  expect(results).toMatchObject(
    [0, 1].map(() => ({
      status: "rejected",
      reason: {
        message: `Failed to close pool for "${owner}" (1 checked out, 1 pending)`,
        cause: { message: `Pool drain exceeded ${poolDrainMs} ms` },
      },
    })),
  );
  expect(socketsClosed).toHaveBeenCalledOnce();
  expect(workerConnectionPermits().held).toBe(0);
});

test("forced close keeps sleeping backends within the worker budget when replacements start at socket close", async () => {
  const url = new URL(inject("postgresAdminUrl"));
  const applicationName = "connection-budget-replacement";
  url.searchParams.set("application_name", applicationName);
  const observer = createTestPool(url.href, { idleTimeoutMillis: 0, max: 1 });
  const max = connectionsPerWorker - 1;
  const replacementPool = createTestPool(url.href, {
    idleTimeoutMillis: 0,
    max,
  });
  const activity = "FROM pg_stat_activity WHERE application_name = $1";
  const liveBackends = `SELECT count(*)::int AS count ${activity}`;
  let counts: number[] = [];
  let heldAtSocketClose: number | undefined;
  await expect(
    runInTestPoolScope("sleeping connections", async () => {
      const pool = createTestPool(url.href, {
        max,
        options: "-c client_connection_check_interval=0",
      });
      const clients = await Promise.all(
        Array.from({ length: max }, () => pool.connect()),
      );
      const queries = Promise.allSettled(
        clients.map((client) => client.query("SELECT pg_sleep(30)")),
      );
      await expect
        .poll(async () => {
          const { rows } = await observer.query<{ count: number }>(
            `${liveBackends} AND wait_event = 'PgSleep'`,
            [applicationName],
          );
          return rows[0]?.count;
        })
        .toBe(max);
      const socketsClosed = Promise.all(
        clients.map(
          (client) =>
            new Promise<void>((resolve) => {
              client.connection.stream.once("close", resolve);
            }),
        ),
      );
      const closing = closePool(pool).catch(() => {});
      await socketsClosed;
      heldAtSocketClose = workerConnectionPermits().held;
      const replacementCounts = await Promise.all(
        Array.from({ length: max }, () =>
          replacementPool.query<{ count: number }>(liveBackends, [
            applicationName,
          ]),
        ),
      );
      counts = replacementCounts.flatMap(({ rows }) =>
        rows.map(({ count }) => count),
      );
      await Promise.all([queries, closing]);
    }),
  ).rejects.toMatchObject({
    cause: { message: `Pool drain exceeded ${poolDrainMs} ms` },
  });
  expect(heldAtSocketClose).toBe(connectionsPerWorker);
  expect(counts).toHaveLength(max);
  expect(Math.max(...counts)).toBe(connectionsPerWorker);
});

test("a scope reports the body failure before the cleanup failure when both fail", async () => {
  const bodyFailure = new Error("test body failed");
  const cleanupFailure = new Error("pool end rejected");
  const result = await runInTestPoolScope(
    "failing body and cleanup",
    async () => {
      const pool = createTestPool(inject("postgresAdminUrl"));
      vi.spyOn(pool, "end").mockRejectedValueOnce(cleanupFailure);
      throw bodyFailure;
    },
  ).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(AggregateError);
  expect(result).toMatchObject({
    errors: [bodyFailure, expect.objectContaining({ cause: cleanupFailure })],
  });
});

test("a rejected pool end keeps checkouts closed, closes idle sockets and waits for other pools", async () => {
  const adminUrl = inject("postgresAdminUrl");
  const failure = new Error("pool end rejected");
  const failedSocketClosed = Promise.withResolvers<void>();
  const failedPoolClosed = Promise.withResolvers<void>();
  const otherPoolEnding = Promise.withResolvers<void>();
  let otherClient: pg.PoolClient | undefined;
  let checkouts: Promise<PromiseSettledResult<unknown>[]> | undefined;
  const scope = runInTestPoolScope(
    "test with a rejected pool end",
    async () => {
      const failedPool = createTestPool(adminUrl);
      const failedClient = await failedPool.connect();
      failedClient.connection.stream.once("close", failedSocketClosed.resolve);
      failedClient.release();
      vi.spyOn(failedPool, "end").mockRejectedValueOnce(failure);
      const otherPool = createTestPool(adminUrl);
      otherClient = await otherPool.connect();
      const end = (otherPool.end as () => Promise<void>).bind(otherPool);
      vi.spyOn(otherPool, "end").mockImplementationOnce(() => {
        otherPoolEnding.resolve();
        return end();
      });
      const closing = closePool(failedPool);
      expect(closePool(failedPool)).toBe(closing);
      void closing.then(failedPoolClosed.resolve, failedPoolClosed.resolve);
      checkouts = Promise.allSettled([
        failedPool.connect().then((client) => client.release()),
        failedPool.query("SELECT 1"),
      ]);
    },
  );
  const reported = vi.fn();
  const result = scope.catch(reported);
  try {
    await Promise.race([
      Promise.all([
        failedPoolClosed.promise,
        failedSocketClosed.promise,
        otherPoolEnding.promise,
      ]),
      result.then(() => {
        throw new Error("Cleanup reported before both pools began closing");
      }),
    ]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reported).not.toHaveBeenCalled();
    expect(workerConnectionPermits().held).toBe(1);
  } finally {
    otherClient?.release();
    await result;
  }
  expect(reported).toHaveBeenCalledWith(
    expect.objectContaining({ cause: failure }),
  );
  expect(await checkouts).toEqual(
    [0, 1].map(() => ({
      status: "rejected",
      reason: expect.objectContaining({
        message: "Cannot use a pool after calling end on the pool",
      }),
    })),
  );
  expect(workerConnectionPermits().held).toBe(0);
});

test.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  "pool maxima, permit limits and cluster worker counts must be positive safe integers (%s)",
  (size) => {
    const url = inject("postgresAdminUrl");
    expect(() => createTestPool(url, { max: size })).toThrow(
      "Test pool max must be a positive safe integer",
    );
    expect(() => new ConnectionPermits(size)).toThrow(
      "Test connection permit limit must be a positive safe integer",
    );
    expect(() => clusterMaxConnections(size)).toThrow(
      "Test worker count must be a positive safe integer",
    );
  },
);

test("a transient control query failure during forced close still returns the permit", async () => {
  const originalQuery = pg.Client.prototype.query;
  let failedOnce = false;
  using _querySpy = vi
    .spyOn(pg.Client.prototype, "query")
    .mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (
        !failedOnce &&
        typeof args[0] === "string" &&
        args[0].includes("pg_terminate_backend")
      ) {
        failedOnce = true;
        return Promise.reject(new Error("transient control query failure"));
      }
      return (originalQuery as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof pg.Client.prototype.query);

  await expect(
    runInTestPoolScope("control query failure", async () => {
      const pool = createTestPool(inject("postgresAdminUrl"), { max: 1 });
      await pool.connect();
    }),
  ).rejects.toMatchObject({
    cause: { message: `Pool drain exceeded ${poolDrainMs} ms` },
  });
  expect(failedOnce).toBe(true);
  expect(workerConnectionPermits().held).toBe(0);
});

test.each(["end", "release"] as const)(
  "%s while a query runs holds the permit until the backend exits",
  async (mode) => {
    const adminUrl = inject("postgresAdminUrl");
    const observer = createTestPool(adminUrl, { idleTimeoutMillis: 0, max: 1 });
    let client: pg.Client | pg.PoolClient;
    if (mode === "end") {
      client = new pg.Client({
        connectionString: adminUrl,
        options: "-c client_connection_check_interval=0",
      });
      await client.connect();
    } else {
      const pool = createTestPool(adminUrl, {
        max: 1,
        options: "-c client_connection_check_interval=0",
      });
      client = await pool.connect();
    }
    const pid = (client as pg.Client & { processID: number }).processID;
    const sleeping = client.query("SELECT pg_sleep(30)").catch(() => {});
    await expect
      .poll(async () => {
        const { rows } = await observer.query<{ wait_event: string | null }>(
          "SELECT wait_event FROM pg_stat_activity WHERE pid = $1",
          [pid],
        );
        return rows[0]?.wait_event;
      })
      .toBe("PgSleep");
    const socketClosed = new Promise<void>((resolve) => {
      client.connection.stream.once("close", resolve);
    });
    if (mode === "end") {
      void client.end();
    } else {
      (client as pg.PoolClient).release(true);
    }
    await socketClosed;
    const heldAtClose = workerConnectionPermits().held;
    try {
      await expect.poll(() => workerConnectionPermits().held).toBe(1);
      const { rows } = await observer.query(
        "SELECT pid FROM pg_stat_activity WHERE pid = $1",
        [pid],
      );
      expect(heldAtClose).toBe(2);
      expect(rows).toEqual([]);
    } finally {
      await observer.query("SELECT pg_terminate_backend($1)", [pid]);
      await sleeping;
    }
  },
);

test("forced pool close removes unreleased clients and marks the pool ended", async () => {
  let leakedPool: TestPool | undefined;
  await expect(
    runInTestPoolScope("unreleased client", async () => {
      leakedPool = createTestPool(inject("postgresAdminUrl"), { max: 1 });
      await leakedPool.connect();
    }),
  ).rejects.toMatchObject({
    cause: { message: `Pool drain exceeded ${poolDrainMs} ms` },
  });
  expect(leakedPool?.totalCount).toBe(0);
  expect(leakedPool?.ended).toBe(true);
});

test("a slow backend exit beyond two seconds still returns its permit without poisoning", async () => {
  const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
  const held = Promise.withResolvers<void>();
  const controlStarted = Promise.withResolvers<void>();
  const originalQuery = pg.Client.prototype.query;
  let heldOnce = false;
  using _querySpy = vi
    .spyOn(pg.Client.prototype, "query")
    .mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const result = (originalQuery as (...a: unknown[]) => unknown).apply(
        this,
        args,
      );
      if (
        !heldOnce &&
        typeof args[0] === "string" &&
        args[0].includes("pg_terminate_backend")
      ) {
        heldOnce = true;
        controlStarted.resolve();
        return held.promise.then(() => result);
      }
      return result;
    } as typeof pg.Client.prototype.query);
  try {
    const client = new pg.Client({
      connectionString: inject("postgresAdminUrl"),
      options: "-c client_connection_check_interval=0",
    });
    await client.connect();
    const sleeping = client.query("SELECT pg_sleep(30)").catch(() => {});
    const socketClosed = new Promise<void>((resolve) => {
      client.connection.stream.once("close", resolve);
    });
    void client.end();
    await socketClosed;
    await controlStarted.promise;
    expect(workerConnectionPermits().held).toBe(1);
    expect(timeoutSpy).toHaveBeenCalled();
    expect(timeoutSpy.mock.calls.at(-1)?.[0]).toBeGreaterThan(2_000);
    held.resolve();
    await expect.poll(() => workerConnectionPermits().held).toBe(0);
    const next = new pg.Client(inject("postgresAdminUrl"));
    await next.connect();
    await next.end();
    await sleeping;
  } finally {
    held.resolve();
    timeoutSpy.mockRestore();
  }
});

test("poisoned permits reject waiting and future acquires with the cause", async () => {
  const permits = new ConnectionPermits(1);
  const cause = new Error("control connection refused");
  const release = await permits.acquire(new AbortController().signal);
  const waiting = permits.acquire(new AbortController().signal);
  expect(permits.waiting).toBe(1);
  permits.poison(cause);
  await expect(waiting).rejects.toMatchObject({
    message: expect.stringContaining(
      "backend termination could not be confirmed",
    ),
    cause,
  });
  await expect(
    permits.acquire(new AbortController().signal),
  ).rejects.toMatchObject({
    message: expect.stringContaining(
      "backend termination could not be confirmed",
    ),
    cause,
  });
  release();
  expect(permits.held).toBe(0);
});

test.each(["promise", "callback"] as const)(
  "ending a client via %s before connect settles queued queries",
  async (form) => {
    const client = new pg.Client(inject("postgresAdminUrl"));
    const query = client.query("SELECT 1");
    if (form === "callback") {
      await new Promise<void>((resolve) => {
        client.end(() => resolve());
      });
    } else {
      await client.end();
    }
    await expect(
      Promise.race([
        query,
        new Promise((_, reject) =>
          setImmediate(() => reject(new Error("queued query did not settle"))),
        ),
      ]),
    ).rejects.toThrow("Connection closed before it was ready");
    await expect(client.query("SELECT 1")).rejects.toThrow("not queryable");
  },
);
