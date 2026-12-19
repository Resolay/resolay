import { describe, expect, test } from "vitest";
import {
  type McpToolList,
  mcpToolBreakingChanges,
  openApiBreakingChanges,
  previousReleaseTag,
  unacknowledged,
} from "./api-check.ts";

const withOasdiff = { timeout: 120_000 };

type Property = { type: string; deprecated?: true; enum?: string[] };

type Api = {
  taskProperties: Record<string, Property>;
  taskRequired: string[];
  newTaskProperties: Record<string, Property>;
  newTaskRequired: string[];
  listParameters: { name: string; required: boolean; deprecated?: true }[];
  listStatuses: number[];
  legacyList: "live" | "deprecated" | "removed";
};

const released: Api = {
  taskProperties: {
    id: { type: "string" },
    title: { type: "string" },
    state: { type: "string", enum: ["open", "done"] },
    summary: { type: "string", deprecated: true },
    note: { type: "string" },
    oldNote: { type: "string", deprecated: true },
  },
  taskRequired: ["id", "title", "state", "summary"],
  newTaskProperties: {
    title: { type: "string" },
    note: { type: "string" },
    oldNote: { type: "string", deprecated: true },
    kind: { type: "string", enum: ["bug", "chore"] },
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
  name: string,
): Record<string, Value> {
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== name),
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

function breakingChangeIds(base: Api, head: Api): string[] {
  return [
    ...new Set(
      openApiBreakingChanges(documentOf(base), documentOf(head)).map(
        ({ id }) => id,
      ),
    ),
  ];
}

describe("the OpenAPI check", () => {
  test("fails when a response field is removed", withOasdiff, () => {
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

  test("passes when an optional field is added", withOasdiff, () => {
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
    withOasdiff,
    () => {
      expect(
        breakingChangeIds(released, {
          ...released,
          taskProperties: without(
            without(released.taskProperties, "summary"),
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
    "passes when an operation or a parameter deprecated at the base is removed",
    withOasdiff,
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
    withOasdiff,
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
    "fails when a field is deprecated and removed in the same change",
    withOasdiff,
    () => {
      expect(
        breakingChangeIds(
          {
            ...released,
            taskProperties: {
              ...released.taskProperties,
              note: { type: "string" },
            },
          },
          {
            ...released,
            taskProperties: without(released.taskProperties, "note"),
          },
        ),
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
      { taskRequired: ["id", "state", "summary"] },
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
  ])("fails when %s", withOasdiff, (_change, change, id) => {
    expect(breakingChangeIds(released, { ...released, ...change })).toEqual([
      id,
    ]);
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
  ])("passes when %s", withOasdiff, (_change, change) => {
    expect(breakingChangeIds(released, { ...released, ...change })).toEqual([]);
  });
});

describe("acknowledged breaking changes", () => {
  const finding = {
    id: "response-non-success-status-removed",
    operation: "GET",
    path: "/api/v1/tasks",
    text: "removed the non-success response with the status `404`",
  };

  test("an entry for the base tag acknowledges exactly its finding", () => {
    const other = { ...finding, path: "/api/v1/projects" };
    expect(
      unacknowledged(
        [finding, other],
        [{ ...finding, baseTag: "v0.2.0" }],
        "v0.2.0",
      ),
    ).toEqual({ breaking: [other], acknowledgedButAbsent: [] });
  });

  test("an entry expires once another tag is the base", () => {
    expect(
      unacknowledged([finding], [{ ...finding, baseTag: "v0.2.0" }], "v0.3.0"),
    ).toEqual({ breaking: [finding], acknowledgedButAbsent: [] });
  });

  test("an entry for the base tag whose finding is gone is reported", () => {
    const entry = { ...finding, baseTag: "v0.2.0" };
    expect(unacknowledged([], [entry], "v0.2.0")).toEqual({
      breaking: [],
      acknowledgedButAbsent: [entry],
    });
  });
});

describe("the MCP check", () => {
  const releasedTools: McpToolList = {
    tools: [
      {
        name: "list_tasks",
        inputSchema: {
          properties: {
            project: {},
            search: {},
            q: { deprecated: true },
          },
          required: ["project"],
        },
      },
      { name: "create_label", deprecated: true, inputSchema: {} },
      { name: "whoami", inputSchema: {} },
    ],
  };

  function withListTasks(
    inputSchema: McpToolList["tools"][number]["inputSchema"],
  ): McpToolList {
    return {
      tools: releasedTools.tools.map((tool) =>
        tool.name === "list_tasks" ? { ...tool, inputSchema } : tool,
      ),
    };
  }

  test("fails when a tool parameter is removed", () => {
    expect(
      mcpToolBreakingChanges(
        releasedTools,
        withListTasks({
          properties: { project: {}, q: { deprecated: true } },
          required: ["project"],
        }),
      ),
    ).toEqual([
      "removed the parameter `search` of the tool `list_tasks` without deprecation",
    ]);
  });

  test("fails when a tool is removed", () => {
    expect(
      mcpToolBreakingChanges(releasedTools, {
        tools: releasedTools.tools.filter(({ name }) => name !== "whoami"),
      }),
    ).toEqual(["removed the tool `whoami` without deprecation"]);
  });

  test("fails when a parameter becomes required or a required one is added", () => {
    expect(
      mcpToolBreakingChanges(
        releasedTools,
        withListTasks({
          properties: {
            project: {},
            search: {},
            q: { deprecated: true },
            status: {},
          },
          required: ["project", "search", "status"],
        }),
      ),
    ).toEqual([
      "the parameter `search` of the tool `list_tasks` became required",
      "added the required parameter `status` to the tool `list_tasks`",
    ]);
  });

  test("passes when a tool or a parameter deprecated at the base is removed, and when a tool or an optional parameter is added", () => {
    expect(
      mcpToolBreakingChanges(releasedTools, {
        tools: [
          {
            name: "list_tasks",
            inputSchema: {
              properties: { project: {}, search: {}, label: {} },
              required: ["project"],
            },
          },
          { name: "whoami", inputSchema: {} },
          { name: "get_task", inputSchema: { required: ["id"] } },
        ],
      }),
    ).toEqual([]);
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
});
