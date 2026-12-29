import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  onTestFinished,
  test,
} from "vitest";
import {
  acknowledgementsIn,
  type Finding,
  judged,
  type McpToolList,
  mcpToolBreakingChanges,
  mcpToolListIn,
  oasdiffIn,
  onOneLine,
  openApiBreakingChanges,
  previousReleaseTag,
  releaseTagsIn,
  workflowCommandData,
} from "./api-check.ts";

const startingOasdiff = { timeout: 120_000 };

let oasdiffDirectory: string;
let oasdiff: string;

beforeAll(() => {
  oasdiffDirectory = mkdtempSync(join(tmpdir(), "resolay-oasdiff-"));
  oasdiff = oasdiffIn(oasdiffDirectory);
}, startingOasdiff.timeout);

afterAll(() => {
  rmSync(oasdiffDirectory, { recursive: true, force: true });
});

type Schema = { [keyword: string]: unknown };

type Api = {
  taskProperties: Record<string, Schema>;
  taskRequired: string[];
  newTaskProperties: Record<string, Schema>;
  newTaskRequired: string[];
  listParameters: { name: string; required: boolean; deprecated?: true }[];
  listStatuses: number[];
  legacyList: "live" | "deprecated" | "removed";
};

const actorId = { $ref: "#/components/schemas/ActorId" };

function deprecatedReferenceTo(reference: Schema): Schema {
  return {
    allOf: [
      reference,
      {
        deprecated: true,
        description: "Deprecated: use `delegateId` instead.",
      },
    ],
  };
}

const released: Api = {
  taskProperties: {
    id: { type: "string" },
    title: { type: "string" },
    state: { type: "string", enum: ["open", "done"] },
    summary: { type: "string", deprecated: true },
    note: { type: "string" },
    oldNote: { type: "string", deprecated: true },
    delegateId: actorId,
    holderId: deprecatedReferenceTo(actorId),
    ownerId: deprecatedReferenceTo(actorId),
  },
  taskRequired: ["id", "title", "state", "summary", "holderId"],
  newTaskProperties: {
    title: { type: "string" },
    note: { type: "string" },
    oldNote: { type: "string", deprecated: true },
    kind: { type: "string", enum: ["bug", "chore"] },
    delegateId: actorId,
    holderId: deprecatedReferenceTo(actorId),
  },
  newTaskRequired: ["title"],
  listParameters: [
    { name: "search", required: false },
    { name: "q", required: false, deprecated: true },
  ],
  listStatuses: [200, 404],
  legacyList: "deprecated",
};

function without<Value>(
  record: Record<string, Value>,
  ...names: string[]
): Record<string, Value> {
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => !names.includes(key)),
  );
}

function documentOf(api: Api) {
  const task = { $ref: "#/components/schemas/Task" };
  const taskAnswer = {
    description: "A task.",
    content: { "application/json": { schema: task } },
  };
  const listTasks = {
    responses: Object.fromEntries(
      api.listStatuses.map((status) => [
        status,
        status === 200 ? taskAnswer : { description: "A refusal." },
      ]),
    ),
  };
  return {
    openapi: "3.1.0",
    info: { title: "Tasks", version: "1" },
    paths: {
      "/api/v1/tasks": {
        get: {
          operationId: "listTasks",
          parameters: api.listParameters.map((parameter) => ({
            ...parameter,
            in: "query",
            schema: { type: "string" },
          })),
          ...listTasks,
        },
        post: {
          operationId: "createTask",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/NewTask" },
              },
            },
          },
          responses: { 201: taskAnswer },
        },
      },
      ...(api.legacyList === "removed"
        ? {}
        : {
            "/api/v1/legacy-tasks": {
              get: {
                operationId: "listLegacyTasks",
                deprecated: api.legacyList === "deprecated",
                ...listTasks,
              },
            },
          }),
    },
    components: {
      schemas: {
        ActorId: { type: "string", pattern: "^[a-z]+_[0-9a-z]+$" },
        Task: {
          type: "object",
          properties: api.taskProperties,
          required: api.taskRequired,
        },
        NewTask: {
          type: "object",
          properties: api.newTaskProperties,
          required: api.newTaskRequired,
        },
      },
    },
  };
}

function ids(base: unknown, head: unknown): string[] {
  return [
    ...new Set(
      openApiBreakingChanges(base as never, head as never, oasdiff).map(
        ({ id }) => id,
      ),
    ),
  ];
}

function breakingChangeIds(base: Api, head: Api): string[] {
  return ids(documentOf(base), documentOf(head));
}

const ownRequestComparison = "request-input-";

function fromOasdiff(found: string[]): string[] {
  return found.filter((id) => !id.startsWith(ownRequestComparison));
}

function withoutDigest(text: string): string {
  return text.replace(/( \[[0-9a-f]{12}\])+$/, "");
}

function eventsDocument(operation: Schema) {
  return {
    openapi: "3.1.0",
    info: { title: "Events", version: "1" },
    paths: {
      "/api/v1/events": { post: { operationId: "events", ...operation } },
    },
  };
}

function inJson(schema: Schema) {
  return { content: { "application/json": { schema } } };
}

function answering(schema: Schema, response: Schema = {}) {
  return {
    responses: {
      200: { description: "Events.", ...inJson(schema), ...response },
    },
  };
}

function accepting(schema: Schema) {
  return {
    requestBody: { required: true, ...inJson(schema) },
    responses: { 200: { description: "Done." } },
  };
}

function withParameter(schema: Schema) {
  return {
    parameters: [{ name: "filter", in: "query", schema }],
    responses: { 200: { description: "Done." } },
  };
}

function object(properties: Record<string, Schema>, required: string[] = []) {
  return { type: "object", properties, required };
}

function eventOf(type: string, properties: Record<string, Schema> = {}) {
  return object({ type: { type: "string", enum: [type] }, ...properties }, [
    "type",
  ]);
}

function eventUnion(...events: Schema[]) {
  return { oneOf: events, discriminator: { propertyName: "type" } };
}

const created = eventOf("task.created");
const closed = eventOf("task.closed");
const handle = { type: "string", pattern: "^[a-z]+$" };
const narrowerHandle = { type: "string", pattern: "^[a-f]+$" };
const anyArray = { type: "array" };
const labelLists = {
  type: "array",
  items: { type: "array", items: { type: "string" } },
};
const cursorHeader = {
  headers: { "x-cursor": { schema: { type: "string" } } },
};

describe("the OpenAPI check", () => {
  test("fails when a response field is removed", startingOasdiff, () => {
    expect(
      breakingChangeIds(released, {
        ...released,
        taskProperties: without(released.taskProperties, "title"),
        taskRequired: released.taskRequired.filter((name) => name !== "title"),
      }),
    ).toEqual(["response-required-property-removed"]);
    expect(
      breakingChangeIds(released, {
        ...released,
        taskProperties: without(released.taskProperties, "note"),
      }),
    ).toEqual(["response-optional-property-removed"]);
  });

  test("passes when an optional field is added", startingOasdiff, () => {
    expect(
      breakingChangeIds(released, {
        ...released,
        taskProperties: {
          ...released.taskProperties,
          dueOn: { type: "string" },
        },
        newTaskProperties: {
          ...released.newTaskProperties,
          dueOn: { type: "string" },
        },
      }),
    ).toEqual([]);
  });

  test(
    "passes when a field deprecated at the base is removed",
    startingOasdiff,
    () => {
      expect(
        breakingChangeIds(released, {
          ...released,
          taskProperties: without(
            released.taskProperties,
            "summary",
            "oldNote",
          ),
          taskRequired: released.taskRequired.filter(
            (name) => name !== "summary",
          ),
          newTaskProperties: without(released.newTaskProperties, "oldNote"),
        }),
      ).toEqual([]);
    },
  );

  test(
    "passes when a field that refers to a named schema is deprecated",
    startingOasdiff,
    () => {
      expect(
        breakingChangeIds(released, {
          ...released,
          taskProperties: {
            ...released.taskProperties,
            delegateId: deprecatedReferenceTo(actorId),
          },
          newTaskProperties: {
            ...released.newTaskProperties,
            delegateId: deprecatedReferenceTo(actorId),
          },
        }),
      ).toEqual([]);
    },
  );

  test(
    "passes when a field that refers to a named schema and was deprecated at the base is removed",
    startingOasdiff,
    () => {
      expect(
        breakingChangeIds(released, {
          ...released,
          taskProperties: without(
            released.taskProperties,
            "holderId",
            "ownerId",
          ),
          taskRequired: released.taskRequired.filter(
            (name) => name !== "holderId",
          ),
          newTaskProperties: without(released.newTaskProperties, "holderId"),
        }),
      ).toEqual([]);
    },
  );

  test(
    "passes when an operation or a parameter deprecated at the base is removed",
    startingOasdiff,
    () => {
      expect(
        breakingChangeIds(released, {
          ...released,
          legacyList: "removed",
          listParameters: released.listParameters.filter(
            ({ name }) => name !== "q",
          ),
        }),
      ).toEqual([]);
    },
  );

  test(
    "fails when an operation that was not deprecated at the base is removed",
    startingOasdiff,
    () => {
      expect(
        breakingChangeIds(
          { ...released, legacyList: "live" },
          { ...released, legacyList: "removed" },
        ),
      ).toEqual(["api-path-removed-without-deprecation"]);
    },
  );

  test(
    "fails when a field deprecated at the base only in the request is removed from the response",
    startingOasdiff,
    () => {
      const base = {
        ...released,
        newTaskProperties: {
          ...released.newTaskProperties,
          note: { type: "string", deprecated: true },
        },
      };
      expect(
        breakingChangeIds(base, {
          ...base,
          taskProperties: without(released.taskProperties, "note"),
        }),
      ).toEqual(["response-optional-property-removed"]);
    },
  );

  test.each<[string, Partial<Api>, string]>([
    [
      "a request field is removed",
      { newTaskProperties: without(released.newTaskProperties, "note") },
      "request-property-removed",
    ],
    [
      "an optional request field becomes required",
      { newTaskRequired: ["title", "note"] },
      "request-property-became-required",
    ],
    [
      "a required request field is added",
      {
        newTaskProperties: {
          ...released.newTaskProperties,
          dueOn: { type: "string" },
        },
        newTaskRequired: ["title", "dueOn"],
      },
      "new-required-request-property",
    ],
    [
      "a required response field becomes optional",
      { taskRequired: ["id", "state", "summary", "holderId"] },
      "response-property-became-optional",
    ],
    [
      "a request field's type changes",
      {
        newTaskProperties: {
          ...released.newTaskProperties,
          note: { type: "integer" },
        },
      },
      "request-property-type-changed",
    ],
    [
      "a value is removed from a request enum",
      {
        newTaskProperties: {
          ...released.newTaskProperties,
          kind: { type: "string", enum: ["bug"] },
        },
      },
      "request-property-enum-value-removed",
    ],
    [
      "a value is removed from a response enum",
      {
        taskProperties: {
          ...released.taskProperties,
          state: { type: "string", enum: ["open"] },
        },
      },
      "response-property-enum-value-removed",
    ],
    [
      "a parameter is removed",
      {
        listParameters: released.listParameters.filter(
          ({ name }) => name !== "search",
        ),
      },
      "request-parameter-removed",
    ],
    [
      "a parameter becomes required",
      {
        listParameters: [
          { name: "search", required: true },
          { name: "q", required: false, deprecated: true },
        ],
      },
      "request-parameter-became-required",
    ],
    [
      "a required parameter is added",
      {
        listParameters: [
          ...released.listParameters,
          { name: "project", required: true },
        ],
      },
      "new-required-request-parameter",
    ],
    [
      "a status code is removed",
      { listStatuses: [200] },
      "response-non-success-status-removed",
    ],
  ])("fails when %s", startingOasdiff, (_change, change, id) => {
    expect(
      fromOasdiff(breakingChangeIds(released, { ...released, ...change })),
    ).toEqual([id]);
  });

  test.each<[string, Schema, Schema, string]>([
    [
      "a request field's pattern changes, wider or narrower",
      accepting(object({ handle })),
      accepting(object({ handle: narrowerHandle })),
      "request-property-pattern-changed",
    ],
    [
      "a parameter's pattern changes, wider or narrower",
      withParameter(handle),
      withParameter(narrowerHandle),
      "request-parameter-pattern-changed",
    ],
    [
      "the type of a field inside a parameter changes",
      withParameter(object({ handle: { type: "integer" } })),
      withParameter(object({ handle })),
      "request-parameter-property-type-changed",
    ],
    [
      "an optional request field becomes read-only",
      accepting(object({ handle })),
      accepting(object({ handle: { ...handle, readOnly: true } })),
      "request-optional-property-became-read-only",
    ],
    [
      "a required request field becomes read-only",
      accepting(object({ handle }, ["handle"])),
      accepting(object({ handle: { ...handle, readOnly: true } }, ["handle"])),
      "request-required-property-became-read-only",
    ],
    [
      "an event type is removed from a response field",
      answering(object({ event: eventUnion(created, closed) })),
      answering(object({ event: eventUnion(created) })),
      "response-property-one-of-removed",
    ],
    [
      "an alternative is removed from a response body",
      answering(eventUnion(created, closed)),
      answering(eventUnion(created)),
      "response-body-one-of-removed",
    ],
    [
      "a value is removed from the enum a response body is",
      answering({ type: "string", enum: ["open", "done"] }),
      answering({ type: "string", enum: ["open"] }),
      "response-mediatype-enum-value-removed",
    ],
    [
      "an optional response header is removed",
      answering(created, cursorHeader),
      answering(created),
      "optional-response-header-removed",
    ],
    [
      "a response header becomes an integer",
      answering(created, cursorHeader),
      answering(created, {
        headers: { "x-cursor": { schema: { type: "integer" } } },
      }),
      "response-header-type-compatible",
    ],
    [
      "a response array loses the schema of its items",
      answering(object({ labels: labelLists })),
      answering(object({ labels: { type: "array", items: anyArray } })),
      "response-property-type-changed",
    ],
    [
      "a nullable response array loses the schema of its items",
      answering({ ...labelLists, type: ["array", "null"] }),
      answering({ type: ["array", "null"] }),
      "response-property-type-changed",
    ],
    [
      "a response's media type is renamed",
      answering(created),
      {
        responses: {
          200: {
            description: "Events.",
            content: { "application/problem+json": { schema: created } },
          },
        },
      },
      "response-media-type-name-specialized",
    ],
  ])("fails when %s", startingOasdiff, (_change, base, head, id) => {
    expect(
      fromOasdiff(ids(eventsDocument(base), eventsDocument(head))),
    ).toEqual([id]);
  });

  test.each<[string, Partial<Api>]>([
    [
      "a value is added to a response enum",
      {
        taskProperties: {
          ...released.taskProperties,
          state: { type: "string", enum: ["open", "done", "archived"] },
        },
      },
    ],
    [
      "an optional parameter is added",
      {
        listParameters: [
          ...released.listParameters,
          { name: "project", required: false },
        ],
      },
    ],
    ["a status code is added", { listStatuses: [200, 404, 409] }],
    [
      "a field is deprecated",
      {
        taskProperties: {
          ...released.taskProperties,
          note: { type: "string", deprecated: true },
        },
      },
    ],
    [
      "a parameter is deprecated",
      {
        listParameters: [
          { name: "search", required: false, deprecated: true },
          { name: "q", required: false, deprecated: true },
        ],
      },
    ],
  ])("passes when %s", startingOasdiff, (_change, change) => {
    expect(breakingChangeIds(released, { ...released, ...change })).toEqual([]);
  });

  test(
    "passes when an operation is deprecated with no sunset date",
    startingOasdiff,
    () => {
      expect(
        breakingChangeIds(
          { ...released, legacyList: "live" },
          { ...released, legacyList: "deprecated" },
        ),
      ).toEqual([]);
    },
  );

  test.each<[string, Schema, Schema]>([
    [
      "an event type is added to a response field",
      answering(object({ event: eventUnion(created) })),
      answering(object({ event: eventUnion(created, closed) })),
    ],
    [
      "an alternative is added to a response body",
      answering(eventUnion(created)),
      answering(eventUnion(created, closed)),
    ],
    [
      "a value is added to the enum a response body is",
      answering({ type: "string", enum: ["open"] }),
      answering({ type: "string", enum: ["open", "done"] }),
    ],
  ])("passes when %s", startingOasdiff, (_change, base, head) => {
    expect(ids(eventsDocument(base), eventsDocument(head))).toEqual([]);
  });

  const legacy = { legacy: { type: "string", deprecated: true } };

  test(
    "passes when a deprecated field leaves one alternative of a union whose alternatives changed places",
    startingOasdiff,
    () => {
      expect(
        ids(
          eventsDocument(
            answering(
              eventUnion(
                eventOf("task.created", legacy),
                eventOf("task.closed", { legacy: { type: "string" } }),
              ),
            ),
          ),
          eventsDocument(
            answering(
              eventUnion(
                eventOf("task.closed", { legacy: { type: "string" } }),
                eventOf("task.created"),
              ),
            ),
          ),
        ),
      ).toEqual([]);
    },
  );

  test(
    "fails when a field leaves the alternative that did not deprecate it, in a union whose alternatives changed places",
    startingOasdiff,
    () => {
      expect(
        ids(
          eventsDocument(
            answering(
              eventUnion(
                eventOf("task.created", legacy),
                eventOf("task.closed", { legacy: { type: "string" } }),
              ),
            ),
          ),
          eventsDocument(
            answering(
              eventUnion(
                eventOf("task.closed"),
                eventOf("task.created", legacy),
              ),
            ),
          ),
        ),
      ).toEqual(["response-optional-property-removed"]);
    },
  );

  test(
    "fails when a deprecated field leaves an alternative that nothing tells apart from the others",
    startingOasdiff,
    () => {
      expect(
        ids(
          eventsDocument(
            answering({
              anyOf: [
                object({ name: { type: "string" }, ...legacy }),
                object({ count: { type: "integer" } }),
              ],
            }),
          ),
          eventsDocument(
            answering({
              anyOf: [
                object({ name: { type: "string" } }),
                object({ count: { type: "integer" } }),
              ],
            }),
          ),
        ),
      ).not.toEqual([]);
    },
  );
});

test(
  "fails when a header of a shared response becomes an integer",
  startingOasdiff,
  () => {
    const sharing = (type: string) => ({
      ...eventsDocument({
        responses: { 429: { $ref: "#/components/responses/Limited" } },
      }),
      components: {
        responses: {
          Limited: {
            description: "A refusal.",
            headers: { "x-window": { schema: { type } } },
          },
        },
      },
    });
    expect(ids(sharing("string"), sharing("integer"))).toEqual([
      "response-header-type-compatible",
    ]);
  },
);

describe("a response union whose released variants write a shared guarantee differently", () => {
  const text = { type: "string" };
  const integer = { type: "integer" };
  const number = { type: "number" };

  function gaining(released: [Schema, Schema], added: Schema): string[] {
    const variants = [
      eventOf("task.created", { value: released[0] }),
      eventOf("task.closed", { value: released[1] }),
      eventOf("task.exported", { value: added }),
    ].map((variant) => ({ ...variant, required: ["type", "value"] }));
    return ids(
      eventsDocument(answering(eventUnion(...variants.slice(0, 2)))),
      eventsDocument(answering(eventUnion(...variants))),
    );
  }

  test.each<[string, [Schema, Schema], Schema]>([
    ["a string beside an integer and a number", [integer, number], text],
    [
      "a number beside a nullable string and a string",
      [{ type: ["string", "null"] }, text],
      number,
    ],
    [
      "zero beside a minimum of one and an exclusive minimum of zero",
      [
        { ...integer, minimum: 1 },
        { ...integer, exclusiveMinimum: 0 },
      ],
      { ...integer, minimum: 0 },
    ],
    [
      "no maximum beside a maximum and an exclusive maximum",
      [
        { ...number, maximum: 9 },
        { ...number, exclusiveMaximum: 10 },
      ],
      number,
    ],
    [
      "the exclusive maximum itself beside a lower maximum",
      [
        { ...number, maximum: 9 },
        { ...number, exclusiveMaximum: 10 },
      ],
      { ...number, maximum: 10 },
    ],
    [
      "a higher maximum beside a maximum and a lower exclusive maximum",
      [
        { ...number, maximum: 9 },
        { ...number, exclusiveMaximum: 8 },
      ],
      { ...number, maximum: 10 },
    ],
    [
      "another value beside a constant and an enum that holds it",
      [
        { ...text, const: "main" },
        { ...text, enum: ["main", "side"] },
      ],
      { ...text, enum: ["other"] },
    ],
    [
      "string items beside integer and number items",
      [
        { type: "array", items: integer },
        { type: "array", items: number },
      ],
      { type: "array", items: text },
    ],
  ])(
    "fails when a new variant allows %s",
    startingOasdiff,
    (_change, released, added) => {
      expect(gaining(released, added)).toEqual(["response-body-one-of-added"]);
    },
  );

  test.each<[string, [Schema, Schema], Schema]>([
    ["a number beside an integer and a number", [integer, number], number],
    [
      "a minimum of one beside an exclusive minimum of zero and a higher minimum",
      [
        { ...number, exclusiveMinimum: 0 },
        { ...number, minimum: 5 },
      ],
      { ...number, minimum: 1 },
    ],
    [
      "a lower exclusive maximum beside a maximum and an exclusive maximum",
      [
        { ...number, maximum: 9 },
        { ...number, exclusiveMaximum: 8 },
      ],
      { ...number, exclusiveMaximum: 9 },
    ],
    [
      "its own value beside two different values",
      [
        { ...text, enum: ["main"] },
        { ...text, enum: ["side"] },
      ],
      { ...text, enum: ["other"] },
    ],
    [
      "its own annotation beside two different annotations",
      [
        { ...text, "x-label": "Created" },
        { ...text, "x-label": "Closed" },
      ],
      { ...text, "x-label": "Exported" },
    ],
  ])(
    "passes when a new variant has %s",
    startingOasdiff,
    (_change, released, added) => {
      expect(gaining(released, added)).toEqual([]);
    },
  );
});

describe("a response that becomes a union", () => {
  function archiving(response: Schema) {
    const withId = (more: Record<string, Schema>, required: string[]) =>
      object({ id: { type: "string" }, ...more }, ["id", ...required]);
    return {
      openapi: "3.1.0",
      info: { title: "Tasks", version: "1" },
      paths: {
        "/api/v1/tasks/{ref}/archive": {
          post: {
            operationId: "archiveTask",
            parameters: [
              {
                name: "ref",
                in: "path",
                required: true,
                schema: { type: "string" },
              },
            ],
            responses: {
              200: { description: "The task.", ...inJson(response) },
            },
          },
        },
      },
      components: {
        schemas: {
          Task: withId({ title: { type: "string" } }, ["title"]),
          HiddenTask: withId({ hidden: { type: "boolean" } }, ["hidden"]),
        },
      },
    };
  }

  test(
    "fails when a response that was one schema becomes a oneOf of it and another schema",
    startingOasdiff,
    () => {
      expect(
        ids(
          archiving({ $ref: "#/components/schemas/Task" }),
          archiving({
            oneOf: [
              { $ref: "#/components/schemas/Task" },
              { $ref: "#/components/schemas/HiddenTask" },
            ],
          }),
        ),
      ).toEqual(["response-body-wrapped-in-one-of-original-preserved"]);
    },
  );
});

describe("a response property that becomes a union", () => {
  const counts = { $ref: "#/components/schemas/ChildCounts" };
  const hiddenCounts = { $ref: "#/components/schemas/HiddenCounts" };

  function taskCounting(childCounts: Schema) {
    return {
      openapi: "3.1.0",
      info: { title: "Tasks", version: "1" },
      paths: {
        "/api/v1/task": {
          get: {
            operationId: "getTask",
            responses: {
              200: {
                description: "The task.",
                ...inJson({ $ref: "#/components/schemas/Task" }),
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Task: object({ id: { type: "string" }, childCounts }, [
            "id",
            "childCounts",
          ]),
          ChildCounts: object({ open: { type: "integer" } }, ["open"]),
          HiddenCounts: object({ hidden: { type: "boolean" } }, ["hidden"]),
          NoCounts: object({ none: { type: "boolean" } }, ["none"]),
        },
      },
    };
  }

  test(
    "fails when a response property that was one schema becomes a oneOf of it and another schema",
    startingOasdiff,
    () => {
      expect(
        ids(
          taskCounting(counts),
          taskCounting({ oneOf: [counts, hiddenCounts] }),
        ),
      ).toContain("response-property-one-of-added");
    },
  );

  test(
    "fails when an existing response oneOf gains an untagged alternative",
    startingOasdiff,
    () => {
      expect(
        ids(
          taskCounting({ oneOf: [counts, hiddenCounts] }),
          taskCounting({
            oneOf: [
              counts,
              hiddenCounts,
              { $ref: "#/components/schemas/NoCounts" },
            ],
          }),
        ),
      ).toContain("response-property-one-of-added");
    },
  );

  test(
    "passes when an existing response anyOf gains a distinct tagged alternative",
    startingOasdiff,
    () => {
      expect(
        ids(
          taskCounting({ anyOf: [created, closed] }),
          taskCounting({ anyOf: [closed, created, eventOf("task.exported")] }),
        ),
      ).toEqual([]);
    },
  );
});

describe("a request parameter that is a union", () => {
  const me = { type: "string", enum: ["me"] };
  const actorIdReference = { $ref: "#/components/schemas/ActorId" };

  function tasksFilteredBy(...alternatives: Schema[]) {
    return {
      openapi: "3.1.0",
      info: { title: "Tasks", version: "1" },
      paths: {
        "/api/v1/tasks": {
          get: {
            operationId: "listTasks",
            parameters: [
              {
                name: "assignee",
                in: "query",
                required: false,
                description: "An actor ID, or `me` for the caller.",
                schema: {
                  anyOf: alternatives,
                  description: "An actor ID, or `me` for the caller.",
                },
              },
            ],
            responses: { 200: { description: "The tasks." } },
          },
        },
      },
      components: {
        schemas: { ActorId: { type: "string", format: "uuid" } },
      },
    };
  }

  const releasedFilter = tasksFilteredBy(me, actorIdReference);

  function changes(head: unknown): string[] {
    return openApiBreakingChanges(
      releasedFilter as never,
      head as never,
      oasdiff,
    ).map(({ id, at, text }) => withoutDigest(`${id} at ${at}: ${text}`));
  }

  test(
    "fails when the alternative `me` is removed from the assignee filter",
    startingOasdiff,
    () => {
      expect(changes(tasksFilteredBy(actorIdReference))).toEqual([
        'request-input-alternative-removed at GET /api/v1/tasks: the query parameter `assignee`: no longer accepts the alternative `{"enum":["me"],"type":"string"}`',
      ]);
    },
  );

  test(
    "fails when the actor ID alternative is removed from the assignee filter",
    startingOasdiff,
    () => {
      expect(changes(tasksFilteredBy(me))).toEqual([
        'request-input-alternative-removed at GET /api/v1/tasks: the query parameter `assignee`: no longer accepts the alternative `{"format":"uuid","type":"string"}`',
      ]);
    },
  );

  test(
    "fails when the actor ID alternative is replaced by another literal",
    startingOasdiff,
    () => {
      expect(
        changes(tasksFilteredBy(me, { type: "string", enum: ["team"] })),
      ).toEqual([
        'request-input-value-narrowed at GET /api/v1/tasks: the query parameter `assignee`: accepts only the values `["team"]`',
      ]);
    },
  );

  test(
    "passes when an alternative is added to the assignee filter",
    startingOasdiff,
    () => {
      expect(
        changes(
          tasksFilteredBy(me, actorIdReference, {
            type: "string",
            enum: ["team"],
          }),
        ),
      ).toEqual([]);
    },
  );
});

describe("a request schema, compared beyond what oasdiff reports", () => {
  const projectName = { type: "string", minLength: 1, maxLength: 100 };

  function creatingProjectNamed(
    name: Schema,
    more: Record<string, Schema> = {},
  ) {
    return {
      openapi: "3.1.0",
      info: { title: "Projects", version: "1" },
      paths: {
        "/api/v1/projects": {
          post: {
            operationId: "createProject",
            requestBody: {
              required: true,
              ...inJson({ $ref: "#/components/schemas/CreateProject" }),
            },
            responses: { 201: { description: "The project." } },
          },
        },
      },
      components: {
        schemas: { CreateProject: object({ name, ...more }, ["name"]) },
      },
    };
  }

  function found(base: unknown, head: unknown): string[] {
    return openApiBreakingChanges(base as never, head as never, oasdiff)
      .filter(({ id }) => id.startsWith(ownRequestComparison))
      .map(({ id, at, text }) => `${id} at ${at}: ${withoutDigest(text)}`);
  }

  const releasedProject = creatingProjectNamed(projectName);
  const shortOrLong = {
    anyOf: [
      { type: "string", minLength: 1, maxLength: 10 },
      { type: "string", minLength: 20, maxLength: 100 },
    ],
  };

  test(
    "fails when a body property becomes a union that leaves out inputs it accepted",
    startingOasdiff,
    () => {
      expect(ids(releasedProject, creatingProjectNamed(shortOrLong))).toEqual([
        "request-input-alternative-removed",
      ]);
      expect(found(releasedProject, creatingProjectNamed(shortOrLong))).toEqual(
        [
          'request-input-alternative-removed at POST /api/v1/projects: the `application/json` request body/properties/name: no longer accepts the alternative `{"maxLength":100,"minLength":1,"type":"string"}`',
        ],
      );
    },
  );

  function creatingProjectFrom(body: Schema) {
    return {
      ...releasedProject,
      paths: {
        "/api/v1/projects": {
          post: {
            operationId: "createProject",
            requestBody: { required: true, ...inJson(body) },
            responses: { 201: { description: "The project." } },
          },
        },
      },
    };
  }

  const createProject = { $ref: "#/components/schemas/CreateProject" };

  test(
    "passes when a request body becomes a oneOf of itself and an alternative of another type",
    startingOasdiff,
    () => {
      expect(
        ids(
          releasedProject,
          creatingProjectFrom({ oneOf: [createProject, { type: "string" }] }),
        ),
      ).toEqual([]);
    },
  );

  test(
    "fails when a request body becomes a oneOf of itself and an alternative that overlaps it",
    startingOasdiff,
    () => {
      expect(
        ids(
          releasedProject,
          creatingProjectFrom({
            oneOf: [createProject, object({ name: projectName })],
          }),
        ).sort(),
      ).toEqual([
        "request-body-wrapped-in-one-of-original-preserved",
        "request-input-one-of-alternative-added",
      ]);
    },
  );

  const viewSaving = (viewType: Schema, required = ["viewType"]) => ({
    ...object({ viewType, layout: { type: "string" } }, required),
    additionalProperties: false,
  });
  const allTasks = viewSaving({ type: "string", const: "allTasks" });
  const myTasks = viewSaving({ type: "string", const: "myTasks" });
  const activeTasks = viewSaving({ type: "string", const: "activeTasks" });
  const idsAfterJoining = (released: Schema[], alternative: Schema) =>
    ids(
      creatingProjectFrom({ oneOf: released }),
      creatingProjectFrom({ oneOf: [...released, alternative] }),
    );

  test(
    "passes when a oneOf of objects gains an alternative, or one gains an optional property, and a property that all require accepts no common value",
    startingOasdiff,
    () => {
      const base = creatingProjectFrom({ oneOf: [allTasks, myTasks] });
      for (const alternatives of [
        [allTasks, myTasks, activeTasks],
        [
          allTasks,
          myTasks,
          viewSaving({ type: "string", enum: ["activeTasks", "backlog"] }),
        ],
        [allTasks, myTasks, viewSaving({ type: "integer" })],
        [
          {
            ...allTasks,
            properties: {
              ...allTasks.properties,
              showEmptyGroupsList: { type: "boolean" },
            },
          },
          myTasks,
        ],
      ]) {
        expect(ids(base, creatingProjectFrom({ oneOf: alternatives }))).toEqual(
          [],
        );
      }
    },
  );

  test.each<[string, Schema]>([
    ["has the same constant", viewSaving({ type: "string", const: "myTasks" })],
    [
      "accepts one of the released values",
      viewSaving({ type: "string", enum: ["activeTasks", "myTasks"] }),
    ],
    ["accepts any value", viewSaving({ type: "string" })],
    [
      "does not require the property",
      viewSaving({ type: "string", const: "activeTasks" }, []),
    ],
    [
      "requires only another property",
      viewSaving({ type: "string", const: "activeTasks" }, ["layout"]),
    ],
  ])(
    "fails when a oneOf of objects gains an alternative that %s",
    startingOasdiff,
    (_, alternative) => {
      expect(idsAfterJoining([allTasks, myTasks], alternative)).toEqual([
        "request-input-one-of-alternative-added",
      ]);
    },
  );

  test(
    "fails when a oneOf gains an object that also accepts null beside another that does",
    startingOasdiff,
    () => {
      const orNull = (schema: Schema) => ({
        ...schema,
        type: ["object", "null"],
      });
      expect(
        idsAfterJoining([allTasks, orNull(myTasks)], orNull(activeTasks)),
      ).toContain("request-input-one-of-alternative-added");
    },
  );

  test(
    "fails when a body property becomes a oneOf of itself and an alternative that overlaps it",
    startingOasdiff,
    () => {
      expect(
        found(
          releasedProject,
          creatingProjectNamed({
            oneOf: [projectName, { type: "string", maxLength: 10 }],
          }),
        ).map((line) => line.split(" at ")[0]),
      ).toEqual([
        "request-input-one-of-alternative-added",
        "request-input-one-of-alternative-added",
      ]);
    },
  );

  test.each<[string, Schema, string]>([
    [
      "takes one constant",
      { ...handle, const: "main" },
      'request-input-value-narrowed at POST /api/v1/events: the query parameter `filter`: accepts only the values `["main"]`',
    ],
    [
      "gains a `not`",
      { ...handle, not: { const: "all" } },
      "request-input-schema-changed at POST /api/v1/events: the query parameter `filter`: `not` changed",
    ],
    [
      "is intersected with a shorter maximum length",
      { allOf: [handle, { type: "string", maxLength: 10 }] },
      "request-input-constraint-tightened at POST /api/v1/events: the query parameter `filter`: `maxLength` is `10`, and was not set",
    ],
  ])("fails when a parameter %s", startingOasdiff, (_change, schema, line) => {
    expect(
      found(
        eventsDocument(withParameter(handle)),
        eventsDocument(withParameter(schema)),
      ),
    ).toEqual([line]);
  });

  test.each<[string, unknown]>([
    [
      "an optional body property is added",
      creatingProjectNamed(projectName, { color: { type: "string" } }),
    ],
    [
      "a maximum length is raised",
      creatingProjectNamed({ ...projectName, maxLength: 200 }),
    ],
    [
      "a body property also accepts another alternative",
      creatingProjectNamed({ anyOf: [projectName, { type: "null" }] }),
    ],
  ])("passes when %s", startingOasdiff, (_change, head) => {
    expect(ids(releasedProject, head)).toEqual([]);
  });

  test(
    "passes when an annotation changes with a new value of a request enum",
    startingOasdiff,
    () => {
      const kindOf = (kinds: string[], labels: string[]) =>
        creatingProjectNamed(projectName, {
          kind: { type: "string", enum: kinds, "x-labels": labels },
        });
      expect(
        ids(
          kindOf(["bug"], ["Bug"]),
          kindOf(["bug", "chore"], ["Bug", "Chore"]),
        ),
      ).toEqual([]);
    },
  );

  test(
    "fails when a new optional property accepts less than the map that covered its name",
    startingOasdiff,
    () => {
      const fields = {
        type: "object",
        additionalProperties: { type: "string", maxLength: 100 },
      };
      const naming = (issuer: Schema) =>
        creatingProjectNamed(projectName, {
          fields: { ...fields, properties: { issuer } },
        });
      const released = creatingProjectNamed(projectName, { fields });
      expect(ids(released, naming({ type: "string", maxLength: 100 }))).toEqual(
        [],
      );
      expect(
        found(released, naming({ type: "string", maxLength: 50 })),
      ).toEqual([
        "request-input-constraint-tightened at POST /api/v1/projects: the `application/json` request body/properties/fields/properties/issuer: `maxLength` is `50`, and was `100`",
      ]);
    },
  );

  test(
    "reports nothing of its own when a schema is rewritten as an intersection that accepts the same inputs, which oasdiff still fails",
    startingOasdiff,
    () => {
      const asIntersection = creatingProjectNamed({
        allOf: [
          { type: "string", minLength: 1 },
          { type: "string", maxLength: 100 },
        ],
      });
      expect(found(releasedProject, asIntersection)).toEqual([]);
      expect(ids(releasedProject, asIntersection)).toEqual([
        "request-property-all-of-added",
      ]);
    },
  );

  test(
    "an acknowledged restriction does not cover a further restriction of the same field",
    startingOasdiff,
    () => {
      const [redOrBlue, redOnly] = [["red", "blue"], ["red"]].map((allowed) =>
        openApiBreakingChanges(
          releasedProject as never,
          creatingProjectNamed({ ...projectName, enum: allowed }) as never,
          oasdiff,
        ),
      );
      const becameEnum = (findings: Finding[] = []) =>
        findings.filter(({ id }) => id === "request-property-became-enum");
      expect(
        becameEnum(redOrBlue).map(({ text }) => withoutDigest(text)),
      ).toEqual(becameEnum(redOnly).map(({ text }) => withoutDigest(text)));
      expect(becameEnum(redOrBlue)).toHaveLength(1);
      expect(
        judged(
          redOnly ?? [],
          (redOrBlue ?? []).map((finding) => ({
            ...finding,
            baseTag: "v0.3.0",
            reason: "Projects are named after their color.",
          })),
          "v0.3.0",
        ).breaking,
      ).toEqual(redOnly);
    },
  );
});

describe("acknowledged breaking changes", () => {
  const finding: Finding = {
    file: "packages/schema/openapi.json",
    id: "response-non-success-status-removed",
    at: "GET /api/v1/tasks",
    text: "removed the non-success response with the status `404`",
  };
  const reason = "The route now redirects.";
  const entry = { ...finding, baseTag: "v0.2.0", reason };
  const nothing = {
    applied: [],
    expired: [],
    outdated: [],
    matchingNothing: [],
  };

  test("an entry for the base tag acknowledges exactly its finding", () => {
    const other = { ...finding, at: "GET /api/v1/projects" };
    expect(judged([finding, other], [entry], "v0.2.0")).toEqual({
      ...nothing,
      breaking: [other],
      applied: [entry],
    });
  });

  test("an entry acknowledges an MCP tool finding the same way", () => {
    const [removed] = mcpToolBreakingChanges(
      { tools: [{ name: "whoami", inputSchema: {} }] },
      { tools: [] },
    );
    expect(removed).toEqual({
      file: "packages/mcp/tools.json",
      id: "mcp-tool-removed",
      at: "whoami",
      text: "removed the tool without deprecation",
    });
    const toolEntry = { ...(removed as Finding), baseTag: "v0.2.0", reason };
    expect(judged([removed as Finding], [toolEntry], "v0.2.0")).toEqual({
      ...nothing,
      breaking: [],
      applied: [toolEntry],
    });
  });

  test("an entry for an older release is ignored without acknowledging a finding", () => {
    expect(judged([finding], [entry], "v0.3.0", ["v0.2.0", "v0.3.0"])).toEqual({
      ...nothing,
      breaking: [finding],
      outdated: [entry],
    });
  });

  test("an entry for an unknown release tag is reported", () => {
    expect(judged([], [entry], "v0.3.0", ["v0.3.0"])).toEqual({
      ...nothing,
      breaking: [],
      expired: [entry],
    });
  });

  test("an entry for a newer release tag is reported", () => {
    const newer = { ...entry, baseTag: "v0.4.0" };
    expect(judged([], [newer], "v0.3.0", ["v0.3.0", "v0.4.0"])).toEqual({
      ...nothing,
      breaking: [],
      expired: [newer],
    });
  });

  test("an entry for the base tag whose finding is gone is reported", () => {
    expect(judged([], [entry], "v0.2.0")).toEqual({
      ...nothing,
      breaking: [],
      matchingNothing: [entry],
    });
  });

  test("an entry must give a reason", () => {
    expect(acknowledgementsIn([entry])).toEqual([entry]);
    expect(() =>
      acknowledgementsIn([{ ...finding, baseTag: "v0.2.0" }]),
    ).toThrow(
      "entry 1 must have exactly the non-empty strings baseTag, file, id, at, text, reason",
    );
    expect(() => acknowledgementsIn([{ ...entry, reason: " " }])).toThrow(
      "entry 1",
    );
  });

  test("the file must be a list of entries with no other keys", () => {
    expect(() => acknowledgementsIn({ entries: [] })).toThrow(
      "must hold a JSON array",
    );
    expect(() => acknowledgementsIn([entry, { ...entry, any: "x" }])).toThrow(
      "entry 2",
    );
  });
});

test("a tool list file must hold tools that each have a name and an input schema", () => {
  const list = { tools: [{ name: "whoami", inputSchema: { type: "object" } }] };
  expect(mcpToolListIn(list, "packages/mcp/tools.json")).toEqual(list);
  for (const malformed of [
    [],
    { tools: [{ name: "whoami" }] },
    { tools: {} },
  ]) {
    expect(() => mcpToolListIn(malformed, "packages/mcp/tools.json")).toThrow(
      "packages/mcp/tools.json must hold `tools`",
    );
  }
});

describe("the MCP check", () => {
  const listTasksInput = {
    type: "object",
    properties: {
      project: { type: "string", pattern: "^[A-Z]+$" },
      search: { type: "string", minLength: 1, maxLength: 200 },
      q: { type: "string", deprecated: true },
      limit: { type: "integer", minimum: 1, maximum: 200 },
      state: { type: "string", enum: ["open", "done"] },
      assignee: { anyOf: [{ type: "string" }, { type: "null" }] },
      labels: { type: "array", items: { type: "string" }, maxItems: 20 },
      due: {
        type: "object",
        properties: { on: { type: "string" }, zone: { type: "string" } },
        required: ["on"],
        additionalProperties: {},
      },
    },
    required: ["project"],
    additionalProperties: false,
  };

  const releasedTools: McpToolList = {
    tools: [
      { name: "list_tasks", inputSchema: listTasksInput },
      { name: "create_label", deprecated: true, inputSchema: {} },
      { name: "whoami", inputSchema: {} },
    ],
  };

  test("omitting additionalProperties, setting it to true, and using an empty schema all allow the same inputs", () => {
    const forms = [
      without(listTasksInput, "additionalProperties"),
      { ...listTasksInput, additionalProperties: true },
      { ...listTasksInput, additionalProperties: {} },
    ];
    for (const base of forms) {
      for (const head of forms) {
        expect(
          mcpToolBreakingChanges(
            { tools: [{ name: "list_tasks", inputSchema: base }] },
            { tools: [{ name: "list_tasks", inputSchema: head }] },
          ),
        ).toEqual([]);
      }
    }
  });

  test("an empty additionalProperties schema does not change the identity of an input union alternative", () => {
    const open = without(listTasksInput, "additionalProperties");
    const withSearch = {
      type: "object",
      properties: { search: { type: "string" } },
      required: ["search"],
    };
    expect(
      mcpToolBreakingChanges(
        {
          tools: [
            { name: "list_tasks", inputSchema: { oneOf: [open, withSearch] } },
          ],
        },
        {
          tools: [
            {
              name: "list_tasks",
              inputSchema: {
                oneOf: [{ ...open, additionalProperties: {} }, withSearch],
              },
            },
          ],
        },
      ),
    ).toEqual([]);
  });

  function withListTasks(inputSchema: Schema): McpToolList {
    return {
      tools: releasedTools.tools.map((tool) =>
        tool.name === "list_tasks"
          ? { ...tool, inputSchema: inputSchema as never }
          : tool,
      ),
    };
  }

  function withProperty(name: string, schema: Schema): McpToolList {
    return withListTasks({
      ...listTasksInput,
      properties: { ...listTasksInput.properties, [name]: schema },
    });
  }

  function changes(head: McpToolList): string[] {
    return mcpToolBreakingChanges(releasedTools, head).map(
      ({ id, at, text }) => `${id} at ${at}: ${withoutDigest(text)}`,
    );
  }

  test("a finding's text ends with a digest of the schema before and after, so an acknowledgement covers one change only", () => {
    const [asString, asBoolean] = ["string", "boolean"].map((type) =>
      mcpToolBreakingChanges(releasedTools, withProperty("limit", { type })),
    );
    expect(asString?.map(({ text }) => withoutDigest(text))).toEqual(
      asBoolean?.map(({ text }) => withoutDigest(text)),
    );
    expect(asString?.[0]?.text).toMatch(/ \[[0-9a-f]{12}\]$/);
    expect(asString?.[0]?.text).not.toBe(asBoolean?.[0]?.text);
    expect(
      judged(
        asBoolean ?? [],
        (asString ?? []).map((finding) => ({
          ...finding,
          baseTag: "v0.3.0",
          reason: "Limits are sent as strings now.",
        })),
        "v0.3.0",
      ).breaking,
    ).toEqual(asBoolean);
  });

  test("fails when an alternative joins a oneOf and may match what another alternative matches", () => {
    const setDue = (alternatives: Schema[]): McpToolList => ({
      tools: [
        { name: "set_due", inputSchema: { oneOf: alternatives } as never },
      ],
    });
    const released = setDue([{ type: "number" }, { type: "string" }]);
    expect(
      mcpToolBreakingChanges(
        released,
        setDue([{ type: "number" }, { type: "string" }, { type: "integer" }]),
      ).map(({ id, text }) => `${id}: ${withoutDigest(text)}`),
    ).toEqual([
      'mcp-one-of-alternative-added: the alternative `{"type":"integer"}` joined a `oneOf`, which refuses an input that matches two alternatives',
    ]);
    expect(
      mcpToolBreakingChanges(
        released,
        setDue([{ type: "number" }, { type: "string" }, { type: "null" }]),
      ),
    ).toEqual([]);
  });

  function toolTaking(name: string, inputSchema: Schema): McpToolList {
    return { tools: [{ name, inputSchema: inputSchema as never }] };
  }

  test("fails when an enum is intersected with one of its literals", () => {
    const type = {
      type: "string",
      enum: ["comment", "handoff", "agent_progress"],
    };
    expect(
      mcpToolBreakingChanges(
        toolTaking("save_comment", object({ type })),
        toolTaking(
          "save_comment",
          object({
            type: { allOf: [type, { type: "string", const: "comment" }] },
          }),
        ),
      ).map(({ id, at, text }) => `${id} at ${at}: ${withoutDigest(text)}`),
    ).toEqual([
      "mcp-enum-value-removed at save_comment/properties/type: removed the value `handoff`",
      "mcp-enum-value-removed at save_comment/properties/type: removed the value `agent_progress`",
    ]);
  });

  test("fails when a closed object is split into an intersection whose closed member lacks a property", () => {
    const closed = {
      type: "object",
      properties: { taskId: { type: "string" }, body: { type: "string" } },
      required: ["taskId", "body"],
      additionalProperties: false,
    };
    expect(
      mcpToolBreakingChanges(
        toolTaking("save_comment", closed),
        toolTaking("save_comment", {
          allOf: [
            {
              type: "object",
              properties: { taskId: { type: "string" } },
              required: ["taskId"],
              additionalProperties: false,
            },
            {
              type: "object",
              properties: { body: { type: "string" } },
              required: ["body"],
            },
          ],
        }),
      ).map(({ id }) => id),
    ).toContain("mcp-schema-changed");
  });

  test("a finding inside a union whose alternatives changed places carries the whole union before and after, so a further restriction is another finding", () => {
    const uuid = { type: "string", format: "uuid" };
    const identifier = { type: "string", pattern: "^[A-Z]+-[0-9]+$" };
    const getTask = (...alternatives: Schema[]) =>
      toolTaking("get_task", object({ id: { anyOf: alternatives } }));
    const [atMostNine, atMostSix] = [9, 6].map((maxLength) =>
      mcpToolBreakingChanges(
        getTask(uuid, identifier),
        getTask({ ...identifier, maxLength }, uuid),
      ),
    );
    expect(atMostNine).not.toEqual([]);
    expect(atMostNine?.map(({ id }) => id)).toEqual(
      atMostSix?.map(({ id }) => id),
    );
    for (const [index, finding] of (atMostNine ?? []).entries()) {
      expect(finding.text).not.toBe(atMostSix?.[index]?.text);
    }
  });

  test("fails when a oneOf gains a second copy of an alternative it has", () => {
    const setDue = (alternatives: Schema[]): McpToolList => ({
      tools: [
        { name: "set_due", inputSchema: { oneOf: alternatives } as never },
      ],
    });
    expect(
      mcpToolBreakingChanges(
        setDue([{ type: "string" }, { type: "number" }]),
        setDue([{ type: "string" }, { type: "number" }, { type: "string" }]),
      ).map(({ id }) => id),
    ).toEqual(["mcp-one-of-alternative-added"]);
  });

  test("passes when a oneOf of literal alternatives gains one with other literals", () => {
    const setState = (...literals: string[]): McpToolList => ({
      tools: [
        {
          name: "set_state",
          inputSchema: {
            oneOf: literals.map((literal) => ({
              type: "string",
              enum: [literal],
            })),
          } as never,
        },
      ],
    });
    expect(
      mcpToolBreakingChanges(setState("a", "b"), setState("a", "b", "c")),
    ).toEqual([]);
    expect(
      mcpToolBreakingChanges(setState("a", "b"), setState("a", "b", "b")).map(
        ({ id }) => id,
      ),
    ).toEqual(["mcp-one-of-alternative-added"]);
  });

  test("fails when a tool parameter is removed", () => {
    expect(
      changes(
        withListTasks({
          ...listTasksInput,
          properties: without(listTasksInput.properties, "search"),
        }),
      ),
    ).toEqual([
      "mcp-property-removed at list_tasks: removed the property `search` without deprecation",
    ]);
  });

  test("fails when a tool is removed", () => {
    expect(
      changes({
        tools: releasedTools.tools.filter(({ name }) => name !== "whoami"),
      }),
    ).toEqual([
      "mcp-tool-removed at whoami: removed the tool without deprecation",
    ]);
  });

  test("fails when a parameter becomes required or a required one is added", () => {
    expect(
      changes(
        withListTasks({
          ...listTasksInput,
          properties: {
            ...listTasksInput.properties,
            status: { type: "string" },
          },
          required: ["project", "search", "status"],
        }),
      ),
    ).toEqual([
      "mcp-property-became-required at list_tasks: the property `search` became required",
      "mcp-required-property-added at list_tasks: added the required property `status`",
    ]);
  });

  test("passes when a tool or a parameter deprecated at the base is removed, and when a tool or an optional parameter is added", () => {
    expect(
      changes({
        tools: [
          {
            name: "list_tasks",
            inputSchema: {
              ...listTasksInput,
              properties: {
                ...without(listTasksInput.properties, "q"),
                label: { type: "string" },
              },
            },
          },
          { name: "whoami", inputSchema: {} },
          {
            name: "get_task",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
          },
        ],
      }),
    ).toEqual([]);
  });

  test.each<[string, McpToolList, string]>([
    [
      "a parameter's type changes",
      withProperty("limit", { type: "string" }),
      "mcp-type-narrowed at list_tasks/properties/limit: no longer accepts the type `integer`",
    ],
    [
      "a value is removed from a parameter's enum",
      withProperty("state", { type: "string", enum: ["open"] }),
      "mcp-enum-value-removed at list_tasks/properties/state: removed the value `done`",
    ],
    [
      "a parameter that took any string takes only listed values",
      withProperty("search", {
        type: "string",
        minLength: 1,
        maxLength: 200,
        enum: ["mine"],
      }),
      'mcp-value-narrowed at list_tasks/properties/search: accepts only the values `["mine"]`',
    ],
    [
      "a maximum is lowered",
      withProperty("limit", { type: "integer", minimum: 1, maximum: 100 }),
      "mcp-constraint-tightened at list_tasks/properties/limit: `maximum` is `100`, and was `200`",
    ],
    [
      "a minimum length is raised",
      withProperty("search", { type: "string", minLength: 3, maxLength: 200 }),
      "mcp-constraint-tightened at list_tasks/properties/search: `minLength` is `3`, and was `1`",
    ],
    [
      "a maximum length is set where there was none",
      withProperty("q", { type: "string", deprecated: true, maxLength: 10 }),
      "mcp-constraint-tightened at list_tasks/properties/q: `maxLength` is `10`, and was not set",
    ],
    [
      "a pattern changes",
      withProperty("project", { type: "string", pattern: "^[A-F]+$" }),
      "mcp-constraint-tightened at list_tasks/properties/project: `pattern` is `^[A-F]+$`, and was `^[A-Z]+$`",
    ],
    [
      "an array accepts fewer items",
      withProperty("labels", {
        type: "array",
        items: { type: "string" },
        maxItems: 5,
      }),
      "mcp-constraint-tightened at list_tasks/properties/labels: `maxItems` is `5`, and was `20`",
    ],
    [
      "the type of an array's items changes",
      withProperty("labels", {
        type: "array",
        items: { type: "integer" },
        maxItems: 20,
      }),
      "mcp-type-narrowed at list_tasks/properties/labels/items: no longer accepts the type `string`",
    ],
    [
      "a property of a nested object is removed",
      withProperty("due", {
        ...listTasksInput.properties.due,
        properties: { on: { type: "string" } },
      }),
      "mcp-property-removed at list_tasks/properties/due: removed the property `zone` without deprecation",
    ],
    [
      "a property of a nested object becomes required",
      withProperty("due", {
        ...listTasksInput.properties.due,
        required: ["on", "zone"],
      }),
      "mcp-property-became-required at list_tasks/properties/due: the property `zone` became required",
    ],
    [
      "an object stops accepting other properties",
      withProperty("due", {
        ...listTasksInput.properties.due,
        additionalProperties: false,
      }),
      "mcp-additional-properties-narrowed at list_tasks/properties/due: no longer accepts the other properties it accepted",
    ],
    [
      "an alternative of a union is removed",
      withProperty("assignee", { type: "string" }),
      'mcp-alternative-removed at list_tasks/properties/assignee: no longer accepts the alternative `{"type":"null"}`',
    ],
    [
      "a keyword this check has no rule for changes",
      withProperty("search", {
        type: "string",
        minLength: 1,
        maxLength: 200,
        not: { const: "all" },
      }),
      "mcp-schema-changed at list_tasks/properties/search: `not` changed",
    ],
  ])("fails when %s", (_change, head, change) => {
    expect(changes(head)).toEqual([change]);
  });

  test("fails when a new optional parameter accepts less than the map that covered its name", () => {
    const labels = {
      type: "object",
      additionalProperties: { type: ["string", "integer"] },
    };
    const label = (color: Schema) =>
      mcpToolBreakingChanges(
        toolTaking("save_label", labels),
        toolTaking("save_label", { ...labels, properties: { color } }),
      ).map(({ id, at, text }) => `${id} at ${at}: ${withoutDigest(text)}`);
    expect(label({ type: ["string", "integer", "null"] })).toEqual([]);
    expect(label({ type: "string" })).toEqual([
      "mcp-type-narrowed at save_label/properties/color: no longer accepts the type `integer`",
    ]);
  });

  test("fails when one of three alternatives is removed", () => {
    const base: McpToolList = {
      tools: [
        {
          name: "set_due",
          inputSchema: {
            anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }],
          },
        },
      ],
    };
    expect(
      mcpToolBreakingChanges(base, {
        tools: [
          {
            name: "set_due",
            inputSchema: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        ],
      }).map(({ id, text }) => `${id}: ${withoutDigest(text)}`),
    ).toEqual([
      'mcp-alternative-removed: no longer accepts the alternative `{"type":"integer"}`',
    ]);
  });

  test.each<[string, McpToolList]>([
    [
      "a value is added to a parameter's enum",
      withProperty("state", { type: "string", enum: ["open", "done", "late"] }),
    ],
    [
      "a maximum is raised and a minimum length is lowered",
      withListTasks({
        ...listTasksInput,
        properties: {
          ...listTasksInput.properties,
          limit: { type: "integer", minimum: 1, maximum: 500 },
          search: { type: "string", maxLength: 200 },
        },
      }),
    ],
    ["a pattern is dropped", withProperty("project", { type: "string" })],
    [
      "an integer parameter accepts any number",
      withProperty("limit", { type: "number", minimum: 1, maximum: 200 }),
    ],
    [
      "a parameter also accepts null",
      withProperty("state", {
        anyOf: [{ type: "string", enum: ["open", "done"] }, { type: "null" }],
      }),
    ],
    [
      "an alternative is added to a union, in another order",
      withProperty("assignee", {
        anyOf: [{ type: "null" }, { type: "integer" }, { type: "string" }],
      }),
    ],
    [
      "an optional property is added to a nested object",
      withProperty("due", {
        ...listTasksInput.properties.due,
        properties: {
          ...listTasksInput.properties.due.properties,
          time: { type: "string" },
        },
      }),
    ],
    [
      "an object starts accepting other properties",
      withListTasks({ ...listTasksInput, additionalProperties: {} }),
    ],
    [
      "a parameter is deprecated",
      withProperty("search", {
        type: "string",
        minLength: 1,
        maxLength: 200,
        deprecated: true,
      }),
    ],
  ])("passes when %s", (_change, head) => {
    expect(changes(head)).toEqual([]);
  });
});

describe("the tag the check compares with", () => {
  test("is the highest 0.x release tag merged into HEAD", () => {
    expect(
      previousReleaseTag(["v0.1.0", "v0.10.0", "v0.9.3", "v0.2.0"], []),
    ).toBe("v0.10.0");
  });

  test("is the release before HEAD's own tag", () => {
    expect(previousReleaseTag(["v0.1.0", "v0.2.0"], ["v0.2.0"])).toBe("v0.1.0");
  });

  test("ignores tags that are not 0.x releases", () => {
    expect(
      previousReleaseTag(["v0.1.0", "v1.0.0", "v0.2.0-rc.1", "nightly"], []),
    ).toBe("v0.1.0");
  });

  test("is absent before the first release", () => {
    expect(previousReleaseTag([], [])).toBeUndefined();
    expect(previousReleaseTag(["v0.1.0"], ["v0.1.0"])).toBeUndefined();
  });

  test("the origin's release tags are read with the commit each points at, annotated or not", () => {
    expect(
      releaseTagsIn(
        [
          "aaaaaa\trefs/tags/v0.1.0",
          "decade\trefs/tags/v0.1.0^{}",
          "c0ffee\trefs/tags/v0.3.0",
          "facade\trefs/tags/nightly",
          "",
        ].join("\n"),
      ),
    ).toEqual([
      { tag: "v0.1.0", commit: "decade" },
      { tag: "v0.3.0", commit: "c0ffee" },
    ]);
  });
});

describe("what the check prints for the workflow runner", () => {
  test("a workflow command's data has %, carriage return and line feed escaped", () => {
    expect(workflowCommandData("100% done\r\n::error::forged")).toBe(
      "100%25 done%0D%0A::error::forged",
    );
  });

  test("a failure line stays on one line", () => {
    expect(onOneLine("first\n::warning::forged\rlast")).toBe(
      "first%0A::warning::forged%0Dlast",
    );
  });
});

describe("the command in a repository", () => {
  const script = fileURLToPath(new URL("api-check.ts", import.meta.url));
  const tools = {
    tools: [{ name: "whoami", inputSchema: { type: "object" } }],
  };
  const openApiFile = "packages/schema/openapi.json";
  const toolsFile = "packages/mcp/tools.json";
  const quietGit = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.test",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.test",
  };

  function git(repository: string, ...args: string[]): void {
    execFileSync("git", args, {
      cwd: repository,
      env: { ...process.env, ...quietGit },
      stdio: "pipe",
    });
  }

  function commit(repository: string, files: Record<string, unknown>): void {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repository, file)), { recursive: true });
      writeFileSync(join(repository, file), JSON.stringify(content));
    }
    git(repository, "add", "--all");
    git(
      repository,
      "commit",
      "--quiet",
      "--allow-empty",
      "--message",
      "change",
    );
  }

  function temporaryDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), "resolay-api-check-repo-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    return directory;
  }

  function repositoryAt(api: Api): string {
    const repository = temporaryDirectory();
    git(repository, "init", "--quiet", "--initial-branch", "main");
    mkdirSync(join(repository, "scripts"));
    copyFileSync(script, join(repository, "scripts/api-check.ts"));
    commit(repository, { [openApiFile]: documentOf(api), [toolsFile]: tools });
    return repository;
  }

  function check(repository: string, environment: Record<string, string> = {}) {
    const { CI: _ci, GITHUB_ACTIONS: _actions, ...inherited } = process.env;
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [join(repository, "scripts/api-check.ts")],
      {
        encoding: "utf8",
        env: { ...inherited, ...quietGit, ...environment },
      },
    );
    return { status, output: `${stdout}${stderr}` };
  }

  const withDueOn: Api = {
    ...released,
    taskProperties: { ...released.taskProperties, dueOn: { type: "string" } },
  };
  const withoutTitle: Api = {
    ...withDueOn,
    taskProperties: without(withDueOn.taskProperties, "title"),
    taskRequired: released.taskRequired.filter((name) => name !== "title"),
  };

  test(
    "compares with the highest release tag merged into HEAD, annotated or lightweight, and exits 1 on a breaking change",
    startingOasdiff,
    () => {
      const repository = repositoryAt(released);
      git(repository, "tag", "--annotate", "--message", "0.3.0", "v0.3.0");
      commit(repository, { [openApiFile]: documentOf(withDueOn) });
      git(repository, "tag", "v0.4.0");
      expect(check(repository)).toEqual({
        status: 0,
        output: "No breaking API change since v0.3.0.\n",
      });

      commit(repository, {});
      expect(check(repository)).toEqual({
        status: 0,
        output: "No breaking API change since v0.4.0.\n",
      });

      commit(repository, { [openApiFile]: documentOf(withoutTitle) });
      const broken = check(repository);
      expect(broken.status).toBe(1);
      expect(broken.output).toContain("Breaking API changes since v0.4.0.");
      expect(broken.output).toContain("(response-required-property-removed)");
    },
  );

  test(
    "exits 1 when a field is deprecated and removed between two releases",
    startingOasdiff,
    () => {
      const repository = repositoryAt(released);
      git(repository, "tag", "v0.3.0");
      commit(repository, {
        [openApiFile]: documentOf({
          ...released,
          taskProperties: {
            ...released.taskProperties,
            note: { type: "string", deprecated: true },
          },
        }),
      });
      expect(check(repository).status).toBe(0);
      commit(repository, {
        [openApiFile]: documentOf({
          ...released,
          taskProperties: without(released.taskProperties, "note"),
        }),
      });
      const removed = check(repository);
      expect(removed.status).toBe(1);
      expect(removed.output).toContain("(response-optional-property-removed)");
    },
  );

  test(
    "exits 1 on a breaking MCP tool change and when the previous release has no tool list",
    startingOasdiff,
    () => {
      const repository = repositoryAt(released);
      git(repository, "tag", "v0.3.0");
      commit(repository, { [toolsFile]: { tools: [] } });
      const removed = check(repository);
      expect(removed.status).toBe(1);
      expect(removed.output).toContain(
        "packages/mcp/tools.json: whoami: removed the tool without deprecation (mcp-tool-removed)",
      );

      git(repository, "rm", "--quiet", toolsFile);
      commit(repository, {});
      git(repository, "tag", "v0.5.0");
      commit(repository, { [toolsFile]: tools });
      const unlisted = check(repository);
      expect(unlisted.status).toBe(1);
      expect(unlisted.output).toContain(
        "v0.5.0 has no packages/mcp/tools.json, so the MCP tools cannot be compared.",
      );
    },
  );

  test(
    "an older acknowledgement is noticed and does not cover a finding against the present base",
    startingOasdiff,
    () => {
      const repository = repositoryAt(released);
      git(repository, "tag", "v0.3.0");
      commit(repository, {
        [toolsFile]: { tools: [] },
        "packages/schema/api-breaking-acknowledged.json": [
          {
            baseTag: "v0.3.0",
            file: toolsFile,
            id: "mcp-tool-removed",
            at: "whoami",
            text: "removed the tool without deprecation",
            reason: "The tool never worked.",
          },
        ],
      });
      expect(check(repository, { GITHUB_ACTIONS: "true" })).toEqual({
        status: 0,
        output:
          "::warning::Acknowledged breaking change since v0.3.0: packages/mcp/tools.json: whoami: removed the tool without deprecation (mcp-tool-removed). Reason: The tool never worked.\n1 acknowledged breaking API changes since v0.3.0, and no other.\n",
      });

      commit(repository, {
        [toolsFile]: { tools: [{ name: "whoami", inputSchema: {} }] },
      });
      git(repository, "tag", "v0.4.0");
      commit(repository, {});
      const beforeFinding = check(repository, { GITHUB_ACTIONS: "true" });
      expect(beforeFinding).toEqual({
        status: 0,
        output:
          "::notice::packages/schema/api-breaking-acknowledged.json: 1 earlier acknowledgement entries are ignored; remove them when adding the next entry.\nNo breaking API change since v0.4.0.\n",
      });

      commit(repository, { [toolsFile]: { tools: [] } });
      const broken = check(repository, { GITHUB_ACTIONS: "true" });
      expect(broken.status).toBe(1);
      expect(broken.output).toContain(
        "::notice::packages/schema/api-breaking-acknowledged.json: 1 earlier acknowledgement entries are ignored",
      );
      expect(broken.output).toContain("Breaking API changes since v0.4.0.");
      expect(broken.output).toContain("removed the tool without deprecation");
    },
  );

  test(
    "in CI, a clone without tags detects a breaking change, and elsewhere it passes with a notice",
    startingOasdiff,
    () => {
      const origin = repositoryAt(released);
      git(origin, "tag", "v0.3.0");
      commit(origin, { [openApiFile]: documentOf(withoutTitle) });
      const clone = join(temporaryDirectory(), "clone");
      git(origin, "clone", "--quiet", "--no-tags", `file://${origin}`, clone);

      const inCi = check(clone, { CI: "true" });
      expect(inCi.status).toBe(1);
      expect(inCi.output).toContain("Breaking API changes since v0.3.0.");
      expect(inCi.output).toContain("(response-required-property-removed)");
      expect(check(clone)).toEqual({
        status: 0,
        output: "No earlier release tag, so there is no API to compare with.\n",
      });
    },
  );

  test(
    "in CI, a clone that lacks the origin's newest release tag exits 1 instead of comparing with an older release",
    startingOasdiff,
    () => {
      const origin = repositoryAt(released);
      git(origin, "tag", "v0.3.0");
      commit(origin, { [openApiFile]: documentOf(withDueOn) });
      git(origin, "tag", "--annotate", "--message", "0.4.0", "v0.4.0");
      commit(origin, {});
      const clone = join(temporaryDirectory(), "clone");
      git(origin, "clone", "--quiet", `file://${origin}`, clone);
      expect(check(clone, { CI: "true" })).toEqual({
        status: 0,
        output: "No breaking API change since v0.4.0.\n",
      });

      git(clone, "tag", "--delete", "v0.4.0");
      commit(clone, { [openApiFile]: documentOf(released) });
      const inCi = check(clone, { CI: "true" });
      expect(inCi.status).toBe(1);
      expect(inCi.output).toContain("Breaking API changes since v0.4.0.");
      expect(inCi.output).toContain("dueOn");
      expect(check(clone)).toEqual({
        status: 0,
        output: "No breaking API change since v0.3.0.\n",
      });
    },
  );

  test(
    "in CI, a release tagged after checkout becomes the baseline without changing local tags",
    startingOasdiff,
    () => {
      const origin = repositoryAt(released);
      git(origin, "tag", "v0.3.0");
      commit(origin, { [openApiFile]: documentOf(withDueOn) });
      commit(origin, {});
      const clone = join(temporaryDirectory(), "clone");
      git(origin, "clone", "--quiet", `file://${origin}`, clone);
      git(origin, "tag", "--annotate", "--message", "0.4.0", "v0.4.0", "HEAD^");
      expect(check(clone, { CI: "true" })).toEqual({
        status: 0,
        output: "No breaking API change since v0.4.0.\n",
      });
      expect(check(clone)).toEqual({
        status: 0,
        output: "No breaking API change since v0.3.0.\n",
      });
    },
  );

  test(
    "in CI, a release tag on a later commit of the origin that HEAD does not contain is no error",
    startingOasdiff,
    () => {
      const origin = repositoryAt(released);
      git(origin, "tag", "v0.3.0");
      commit(origin, {});
      const clone = join(temporaryDirectory(), "clone");
      git(origin, "clone", "--quiet", `file://${origin}`, clone);
      commit(origin, {});
      git(origin, "tag", "v0.4.0");
      expect(check(clone, { CI: "true" })).toEqual({
        status: 0,
        output: "No breaking API change since v0.3.0.\n",
      });
    },
  );

  test(
    "an acknowledgement's reason cannot start a workflow command of its own",
    startingOasdiff,
    () => {
      const repository = repositoryAt(released);
      git(repository, "tag", "v0.3.0");
      commit(repository, {
        [toolsFile]: { tools: [] },
        "packages/schema/api-breaking-acknowledged.json": [
          {
            baseTag: "v0.3.0",
            file: toolsFile,
            id: "mcp-tool-removed",
            at: "whoami",
            text: "removed the tool without deprecation",
            reason: "100% unused.\n::error::forged",
          },
        ],
      });
      const { status, output } = check(repository, { GITHUB_ACTIONS: "true" });
      expect(status).toBe(0);
      expect(output.split("\n")[0]).toMatch(
        /Reason: 100%25 unused\.%0A::error::forged$/,
      );
      expect(output.split("\n")).toHaveLength(3);
    },
  );

  test("in CI, the first release passes with a notice", startingOasdiff, () => {
    const origin = repositoryAt(released);
    git(origin, "tag", "--annotate", "--message", "0.1.0", "v0.1.0");
    const clone = join(temporaryDirectory(), "clone");
    git(origin, "clone", "--quiet", `file://${origin}`, clone);
    expect(check(clone, { CI: "true" })).toEqual({
      status: 0,
      output: "No earlier release tag, so there is no API to compare with.\n",
    });
  });
});
