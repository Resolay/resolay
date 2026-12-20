import {
  Liveness,
  MigrationsPendingProblem,
  OpenApiDocument,
  openApiDocument,
  problemMediaType,
  Readiness,
} from "@resolay/schema";
import pg from "pg";
import { describe, expect, test, vi } from "vitest";
import { migrateUnderLock } from "../src/db/migrations.ts";
import { appFor } from "./client.ts";
import { createDatabase } from "./database.ts";

describe("GET /healthz", () => {
  test("answers ok without touching the database", async () => {
    const unreachable = new pg.Pool({
      connectionString: "postgres://nobody@127.0.0.1:1/none",
    });
    const response = await appFor({ pool: unreachable }).request("/healthz");
    expect(response.status).toBe(200);
    expect(Liveness.parse(await response.json())).toEqual({ status: "ok" });
  });
});

describe("GET /readyz", () => {
  test("is ready when every migration is applied", async () => {
    const { pool } = await createDatabase("migrated");
    const response = await appFor({ pool }).request("/readyz");
    expect(response.status).toBe(200);
    expect(Readiness.parse(await response.json())).toEqual({
      status: "ready",
    });
  });

  test("lists pending migrations on an empty database, then becomes ready after migrating", async () => {
    const { pool } = await createDatabase("empty");
    const app = appFor({ pool });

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
    const response = await appFor({ pool: unreachable }).request("/readyz");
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
      const response = await appFor({ pool: first }).request("/readyz");
      expect(response.status).toBe(200);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  });
});

test("an unexpected error answers 500 with a problem document", async () => {
  const unreachable = new pg.Pool({
    connectionString: "postgres://nobody@127.0.0.1:1/none",
  });
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const response = await appFor({ pool: unreachable }).request(
    "/api/v1/instance",
  );
  write.mockRestore();
  expect(response.status).toBe(500);
  expect(response.headers.get("content-type")).toBe(problemMediaType);
  expect(await response.json()).toMatchObject({
    type: "urn:resolay:problem:internal",
  });
});

test("GET /api/v1/openapi.json serves the contract", async () => {
  const { pool } = await createDatabase();
  const response = await appFor({ pool }).request("/api/v1/openapi.json");
  expect(OpenApiDocument.parse(await response.json())).toEqual(
    openApiDocument(),
  );
});

test("the generated contract accepts an actor summary or null for an audit entry's actor", () => {
  expect(openApiDocument().components?.schemas?.AuditEntry).toMatchObject({
    properties: {
      actor: {
        anyOf: [
          { $ref: "#/components/schemas/ActorSummary" },
          { type: "null" },
        ],
      },
    },
  });
});

test("no shared schema component accepts null", () => {
  const components = openApiDocument().components?.schemas ?? {};
  const nullable = Object.entries(components)
    .filter(([, schema]) => {
      const { type, enum: values } = schema as {
        type?: unknown;
        enum?: unknown[];
      };
      return (
        (Array.isArray(type) && type.includes("null")) ||
        values?.includes(null) === true
      );
    })
    .map(([name]) => name);
  expect(nullable).toEqual([]);
});

test("every OpenAPI 429 response declares Retry-After as required integer seconds", () => {
  const document = openApiDocument();
  const { responses: shared } = document.components ?? {};
  const documented = [];
  for (const [path, methods] of Object.entries(document.paths ?? {})) {
    for (const [verb, operation] of Object.entries(methods)) {
      const response = operation.responses?.["429"];
      if (!response) continue;
      const resolved =
        "$ref" in response
          ? shared?.[response.$ref.split("/").at(-1) ?? ""]
          : response;
      expect(resolved, `${verb} ${path}`).toMatchObject({
        headers: {
          "Retry-After": { required: true, schema: { type: "integer" } },
        },
      });
      documented.push(`${verb} ${path}`);
    }
  }
  expect(documented).toEqual(
    expect.arrayContaining([
      "post /api/v1/setup",
      "post /api/v1/auth/login",
      "post /api/v1/me/push-subscriptions/test",
      "post /oauth/token",
      "post /oauth/revoke",
    ]),
  );
});
