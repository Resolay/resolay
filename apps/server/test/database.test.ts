import { afterAll, describe, expect, inject, test } from "vitest";
import {
  connectionsPerTestPool,
  connectionsPerWorker,
} from "./connection-budget.ts";
import {
  closePool,
  createDatabase,
  createTestPool,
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
  });
});

test("a worker rejects pools that would exceed its connection budget", () => {
  const adminUrl = inject("postgresAdminUrl");
  const pools = Array.from(
    { length: connectionsPerWorker / connectionsPerTestPool },
    () => createTestPool(adminUrl),
  );
  expect(pools.map((pool) => pool.options.max)).toEqual(
    pools.map(() => connectionsPerTestPool),
  );
  expect(() => createTestPool(adminUrl, { max: 1 })).toThrow(
    "test connection budget",
  );
});

test("an early pool close frees its reservation once all clients disconnect", async () => {
  const adminUrl = inject("postgresAdminUrl");
  const pool = createTestPool(adminUrl, { max: 1 });
  createTestPool(adminUrl, { max: connectionsPerWorker - 1 });
  const client = await pool.connect();
  const closing = closePool(pool);
  try {
    expect(closePool(pool)).toBe(closing);
    expect(() => createTestPool(adminUrl, { max: 1 })).toThrow(
      "test connection budget",
    );
  } finally {
    client.release();
    await closing;
  }

  createTestPool(adminUrl, { max: 1 });
  await closePool(pool);
  expect(() => createTestPool(adminUrl, { max: 1 })).toThrow(
    "test connection budget",
  );
});
