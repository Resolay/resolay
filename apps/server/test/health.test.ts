import {
  Liveness,
  MigrationsPendingProblem,
  OpenApiDocument,
  openApiDocument,
  problemMediaType,
  Readiness,
} from "@resolay/schema";
import pg from "pg";
import { describe, expect, test } from "vitest";
import { migrateUnderLock } from "../src/db/migrations.ts";
import { createApp } from "../src/http/app.ts";
import { createDatabase } from "./database.ts";

describe("GET /healthz", () => {
  test("answers ok without touching the database", async () => {
    const unreachable = new pg.Pool({
      connectionString: "postgres://nobody@127.0.0.1:1/none",
    });
    const response = await createApp({ pool: unreachable }).request("/healthz");
    expect(response.status).toBe(200);
    expect(Liveness.parse(await response.json())).toEqual({ status: "ok" });
  });
});

describe("GET /readyz", () => {
  test("is ready when every migration is applied", async () => {
    const { pool } = await createDatabase("migrated");
    const response = await createApp({ pool }).request("/readyz");
    expect(response.status).toBe(200);
    expect(Readiness.parse(await response.json())).toEqual({
      status: "ready",
    });
  });

  test("lists pending migrations on an empty database, then becomes ready after migrating", async () => {
    const { pool } = await createDatabase("empty");
    const app = createApp({ pool });

    const before = await app.request("/readyz");
    expect(before.status).toBe(503);
    expect(before.headers.get("content-type")).toBe(problemMediaType);
    const problem = MigrationsPendingProblem.parse(await before.json());
    expect(problem.pendingMigrations).toContain("0000_initial");

    await migrateUnderLock(pool);
    expect((await app.request("/readyz")).status).toBe(200);
  });

  test("reports the database as unavailable when it cannot connect", async () => {
    const unreachable = new pg.Pool({
      connectionString: "postgres://nobody@127.0.0.1:1/none",
    });
    const response = await createApp({ pool: unreachable }).request("/readyz");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      type: "urn:resolay:problem:database-unavailable",
    });
  });
});

describe("migrations", () => {
  test("concurrent starts migrate once and leave the database ready", async () => {
    const { url } = await createDatabase("empty");
    const pools = Array.from(
      { length: 4 },
      () => new pg.Pool({ connectionString: url }),
    );
    try {
      await Promise.all(pools.map((pool) => migrateUnderLock(pool)));
      const first = pools[0] as pg.Pool;
      const response = await createApp({ pool: first }).request("/readyz");
      expect(response.status).toBe(200);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  });
});

test("GET /api/v1/openapi.json serves the contract", async () => {
  const { pool } = await createDatabase();
  const response = await createApp({ pool }).request("/api/v1/openapi.json");
  expect(OpenApiDocument.parse(await response.json())).toEqual(
    openApiDocument(),
  );
});
