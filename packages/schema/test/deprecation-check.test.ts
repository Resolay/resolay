import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
} from "@asteasolutions/zod-to-openapi";
import { createRoute, z } from "@hono/zod-openapi";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  oasdiffIn,
  openApiBreakingChanges,
} from "../../../scripts/api-check.ts";
import { ActorId } from "../src/actors.ts";
import { deprecated } from "../src/deprecation.ts";
import { DueOn } from "../src/tasks.ts";

const startingOasdiff = 120_000;

let oasdiffDirectory: string;
let oasdiff: string;

beforeAll(() => {
  oasdiffDirectory = mkdtempSync(join(tmpdir(), "resolay-oasdiff-"));
  oasdiff = oasdiffIn(oasdiffDirectory);
}, startingOasdiff);

afterAll(() => {
  rmSync(oasdiffDirectory, { recursive: true, force: true });
});

function documentWhoseTaskHas(shape: z.ZodRawShape) {
  const task = z.object(shape).openapi("Task");
  const inJson = { content: { "application/json": { schema: task } } };
  const registry = new OpenAPIRegistry();
  registry.register("DueOn", DueOn);
  registry.registerPath(
    createRoute({
      method: "put",
      path: "/api/v1/task",
      operationId: "replaceTask",
      request: { body: { required: true, ...inJson } },
      responses: { 200: { description: "The task.", ...inJson } },
    }),
  );
  return JSON.parse(
    JSON.stringify(
      new OpenApiGeneratorV31(registry.definitions).generateDocument({
        openapi: "3.1.0",
        info: { title: "Tasks", version: "1" },
      }),
    ),
  );
}

const released = documentWhoseTaskHas({
  delegateId: ActorId,
  holderId: ActorId.optional(),
});
const deprecating = documentWhoseTaskHas({
  delegateId: ActorId,
  holderId: deprecated(ActorId.optional(), "delegateId"),
});
const removed = documentWhoseTaskHas({ delegateId: ActorId });

function breakingChangeIds(base: unknown, head: unknown): string[] {
  return openApiBreakingChanges(base as never, head as never, oasdiff).map(
    ({ id }) => id,
  );
}

test("a deprecated property that refers to a named schema wraps the reference with the mark", () => {
  expect(deprecating.components.schemas.Task.properties.holderId).toEqual({
    allOf: [
      { $ref: "#/components/schemas/ActorId" },
      {
        deprecated: true,
        description: "Deprecated: use `delegateId` instead.",
      },
    ],
  });
});

test("the API check passes when a property that refers to a named schema is deprecated", {
  timeout: startingOasdiff,
}, () => {
  expect(breakingChangeIds(released, deprecating)).toEqual([]);
});

test("the API check passes when that property is removed after a release deprecated it", {
  timeout: startingOasdiff,
}, () => {
  expect(breakingChangeIds(deprecating, removed)).toEqual([]);
});

test("the API check fails when that property is removed with no release that deprecated it", {
  timeout: startingOasdiff,
}, () => {
  expect(breakingChangeIds(released, removed).sort()).toEqual([
    "request-input-property-removed",
    "request-property-removed",
    "response-optional-property-removed",
  ]);
});

function documentWhoseTasksPageBy(cursor: z.ZodType) {
  const registry = new OpenAPIRegistry();
  registry.registerPath(
    createRoute({
      method: "get",
      path: "/api/v1/tasks",
      operationId: "listTasks",
      request: { query: z.object({ cursor }) },
      responses: { 200: { description: "The tasks." } },
    }),
  );
  return JSON.parse(
    JSON.stringify(
      new OpenApiGeneratorV31(registry.definitions).generateDocument({
        openapi: "3.1.0",
        info: { title: "Tasks", version: "1" },
      }),
    ),
  );
}

test("the API check fails when the cursor parameter is intersected with a maximum length, which the generator writes as allOf", {
  timeout: startingOasdiff,
}, () => {
  const intersected = documentWhoseTasksPageBy(
    z.intersection(z.string().min(1), z.string().max(10)).optional(),
  );
  expect(
    intersected.paths["/api/v1/tasks"].get.parameters[0].schema.allOf,
  ).toHaveLength(2);
  expect(
    breakingChangeIds(
      documentWhoseTasksPageBy(z.string().min(1).optional()),
      intersected,
    ),
  ).toContain("request-input-constraint-tightened");
});

const releasedWithDueOn = documentWhoseTaskHas({
  delegateId: ActorId,
  dueOn: z.nullable(DueOn),
});
const deprecatingDueOn = documentWhoseTaskHas({
  delegateId: ActorId,
  dueOn: deprecated(z.nullable(DueOn), "dueDate"),
});

test("a nullable property that refers to a named schema is generated as a wrapped reference, and inline once it is deprecated", () => {
  expect(releasedWithDueOn.components.schemas.Task.properties.dueOn).toEqual({
    allOf: [
      { $ref: "#/components/schemas/DueOn" },
      { type: ["string", "null"] },
    ],
  });
  expect(deprecatingDueOn.components.schemas.Task.properties.dueOn).toEqual({
    type: ["string", "null"],
    format: "date",
    example: "2026-12-31",
    deprecated: true,
    description: "Deprecated: use `dueDate` instead.",
  });
});

test("the API check passes when a nullable property that refers to a named schema is deprecated", {
  timeout: startingOasdiff,
}, () => {
  expect(breakingChangeIds(releasedWithDueOn, deprecatingDueOn)).toEqual([]);
});

test("the API check passes when that nullable property is removed after a release deprecated it", {
  timeout: startingOasdiff,
}, () => {
  expect(breakingChangeIds(deprecatingDueOn, removed)).toEqual([]);
});

test("the API check fails when that nullable property stops accepting null", {
  timeout: startingOasdiff,
}, () => {
  expect(
    breakingChangeIds(
      releasedWithDueOn,
      documentWhoseTaskHas({ delegateId: ActorId, dueOn: DueOn }),
    ),
  ).not.toEqual([]);
});
