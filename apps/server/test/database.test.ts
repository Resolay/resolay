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
  connectionPermitWaitMs,
  workerConnectionPermits,
} from "./connection-permits.ts";
import {
  closePool,
  createDatabase,
  createTestPool,
  poolDrainMs,
  runInTestPoolScope,
  type TestDatabase,
} from "./database.ts";

describe("database fixture lifetime", () => {
  let fixture: TestDatabase;
  let disconnected = false;

  test("a test's database connections are released before file teardown", async () => {
    fixture = await createDatabase();
    const client = await fixture.pool.connect();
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

test("a worker held at its connection budget rejects a new connection after the named permit wait", async () => {
  await occupyConnections(connectionsPerWorker);
  const client = new pg.Client(inject("postgresAdminUrl"));
  try {
    await expect(client.connect()).rejects.toThrow(
      `Exceeded the test connection budget of ${connectionsPerWorker} per worker (${connectionsPerWorker} held) after waiting ${connectionPermitWaitMs} ms`,
    );
  } finally {
    await client.end();
  }
  expect(workerConnectionPermits().waiting).toBe(0);
});

test("ending a client waiting for a permit aborts its connect and leaves the existing permits held", async () => {
  await occupyConnections(connectionsPerWorker);
  const client = new pg.Client(inject("postgresAdminUrl"));
  const connecting = expect(client.connect()).rejects.toThrow(
    "Connection closed before it was ready",
  );
  try {
    expect(workerConnectionPermits().waiting).toBe(1);
  } finally {
    await client.end();
    await connecting;
  }
  expect(workerConnectionPermits().waiting).toBe(0);
  expect(workerConnectionPermits().held).toBe(connectionsPerWorker);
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

test("pool drain times out by test name, force-closes sockets, and rejects queued checkouts", async () => {
  const socketsClosed = vi.fn();
  const owner = "test with an outstanding checkout";
  await expect(
    runInTestPoolScope(owner, async () => {
      const pool = createTestPool(inject("postgresAdminUrl"), { max: 1 });
      const client = await pool.connect();
      client.connection.stream.once("close", socketsClosed);
      const lastCheckout = pool.connect();
      void lastCheckout.catch(() => {});
      const closing = closePool(pool);
      await expect(lastCheckout).rejects.toThrow(owner);
      await expect(closing).rejects.toMatchObject({
        message: `Failed to close pool for "${owner}" (1 checked out, 1 pending)`,
        cause: { message: `Pool drain exceeded ${poolDrainMs} ms` },
      });
    }),
  ).rejects.toThrow(owner);
  expect(socketsClosed).toHaveBeenCalledOnce();
  expect(workerConnectionPermits().held).toBe(0);
});

test("a rejected pool end stays rejected, closes idle sockets, and waits for other pools", async () => {
  const adminUrl = inject("postgresAdminUrl");
  const failure = new Error("pool end rejected");
  const failedSocketClosed = Promise.withResolvers<void>();
  const otherPoolEnding = Promise.withResolvers<void>();
  let otherClient: pg.PoolClient | undefined;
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
    },
  );
  const reported = vi.fn();
  const result = scope.catch(reported);
  try {
    await Promise.race([
      Promise.all([failedSocketClosed.promise, otherPoolEnding.promise]),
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
