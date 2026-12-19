import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
} from "@asteasolutions/zod-to-openapi";
import { z } from "@hono/zod-openapi";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  oasdiffIn,
  openApiBreakingChanges,
} from "../../../scripts/api-check.ts";
import { deprecated } from "../src/deprecation.ts";
import {
  Event,
  EventsPage,
  listEventsRoute,
  TaskCreatedEvent,
} from "../src/events.ts";
import { Me, meRoute } from "../src/me.ts";
import { openApiDocumentConfig } from "../src/openapi.ts";
import { Task } from "../src/tasks.ts";

let directory: string;
let oasdiff: string;

const comparingGeneratedResponses = { timeout: 120_000 };

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "resolay-oasdiff-"));
  oasdiff = oasdiffIn(directory);
}, 120_000);

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

function document(
  route: typeof meRoute | typeof listEventsRoute,
  schema: z.ZodType,
  task: z.ZodType = Task,
) {
  const registry = new OpenAPIRegistry();
  registry.register("Task", task);
  registry.registerPath({
    ...route,
    responses: {
      ...route.responses,
      200: {
        ...route.responses[200],
        content: { "application/json": { schema } },
      },
    },
  });
  return new OpenApiGeneratorV31(registry.definitions).generateDocument(
    openApiDocumentConfig,
  );
}

function breakingChangeIds(
  base: ReturnType<typeof document>,
  head: ReturnType<typeof document>,
) {
  return openApiBreakingChanges(base as never, head as never, oasdiff).map(
    ({ id }) => id,
  );
}

test(
  "fails when Me becomes nullable in the generated response",
  comparingGeneratedResponses,
  () => {
    expect(
      breakingChangeIds(
        document(meRoute, Me),
        document(meRoute, Me.nullable()),
      ),
    ).toContain("response-body-one-of-added");
  },
);

test(
  "fails when Me gains a second human variant without scopes",
  comparingGeneratedResponses,
  () => {
    const humanWithoutScopes = Me.options[0]
      .omit({ scopes: true })
      .extend({ projects: z.null() });
    const meWithAnotherHuman = z
      .discriminatedUnion("kind", [...Me.options, humanWithoutScopes])
      .openapi("Me");
    expect(
      breakingChangeIds(
        document(meRoute, Me),
        document(meRoute, meWithAnotherHuman),
      ),
    ).toContain("response-body-one-of-added");
  },
);

const SystemMe = z.object({
  ...Me.options[1].shape,
  kind: z.literal("system"),
});

test.each([
  ["scopes is missing", SystemMe.omit({ scopes: true })],
  ["projects is null", SystemMe.extend({ projects: z.null() })],
  [
    "projects can contain strings",
    SystemMe.extend({ projects: z.array(z.string()) }),
  ],
])(
  "fails when the generated Me gains a system variant where %s",
  comparingGeneratedResponses,
  (_, system) => {
    const extended = z
      .discriminatedUnion("kind", [...Me.options, system])
      .openapi("Me");
    expect(
      breakingChangeIds(document(meRoute, Me), document(meRoute, extended)),
    ).toContain("response-body-one-of-added");
  },
);

test(
  "passes when the generated Me gains a system variant with all shared fields",
  comparingGeneratedResponses,
  () => {
    const extended = z
      .discriminatedUnion("kind", [...Me.options, SystemMe])
      .openapi("Me");
    expect(
      breakingChangeIds(document(meRoute, Me), document(meRoute, extended)),
    ).toEqual([]);
  },
);

test(
  "passes when a deprecated optional field is removed from a generated inline Me variant",
  comparingGeneratedResponses,
  () => {
    const withLegacy = z
      .discriminatedUnion("kind", [
        Me.options[0].extend({
          legacy: deprecated(z.string().optional(), "id"),
        }),
        Me.options[1],
      ])
      .openapi("Me");
    const released = document(meRoute, withLegacy);
    const generated = released.components?.schemas?.Me;
    expect(generated).not.toHaveProperty("discriminator");
    expect(generated).toHaveProperty(
      "oneOf.0.allOf.1.properties.legacy.deprecated",
      true,
    );
    expect(breakingChangeIds(released, document(meRoute, Me))).toEqual([]);
  },
);

test(
  "passes when a new Me variant accompanies removal of a released deprecated required field",
  comparingGeneratedResponses,
  () => {
    const legacy = deprecated(z.string(), "id");
    const released = z
      .discriminatedUnion("kind", [
        Me.options[0].extend({ legacy }),
        Me.options[1].extend({ legacy }),
      ])
      .openapi("Me");
    const extended = z
      .discriminatedUnion("kind", [...Me.options, SystemMe])
      .openapi("Me");
    expect(
      breakingChangeIds(
        document(meRoute, released),
        document(meRoute, extended),
      ),
    ).toEqual([]);
  },
);

test.each([
  [
    "keeps the shared nested field",
    z.object({ id: z.uuid(), count: z.number().min(1), service: z.string() }),
    [],
  ],
  [
    "omits the shared nested field",
    z.object({ count: z.number().min(1), service: z.string() }),
    ["response-body-one-of-added"],
  ],
  [
    "changes the shared nested field type",
    z.object({ id: z.number(), count: z.number().min(1) }),
    ["response-body-one-of-added"],
  ],
  [
    "drops the minimum shared by both variants",
    z.object({ id: z.uuid(), count: z.number() }),
    ["response-body-one-of-added"],
  ],
] as const)(
  "checks a new Me variant whose payload %s",
  comparingGeneratedResponses,
  (_, details, findings) => {
    const human = Me.options[0].extend({
      details: z.object({
        id: z.uuid(),
        count: z.number().min(1),
        value: z.string(),
        email: z.email(),
      }),
    });
    const agent = Me.options[1].extend({
      details: z.object({
        id: z.uuid(),
        count: z.number().min(2),
        value: z.number(),
        label: z.string(),
      }),
    });
    const released = z.discriminatedUnion("kind", [human, agent]).openapi("Me");
    const system = SystemMe.extend({
      details: details.extend({ value: z.boolean() }),
    });
    const extended = z
      .discriminatedUnion("kind", [human, agent, system])
      .openapi("Me");
    expect(
      breakingChangeIds(
        document(meRoute, released),
        document(meRoute, extended),
      ),
    ).toEqual(findings);
  },
);

const TaskExportedEvent = z.object({
  ...TaskCreatedEvent.shape,
  type: z.literal("task.exported"),
  data: z.object({ exportId: z.uuid(), format: z.string() }),
});

function eventsPageWithTaskExported(event: z.ZodObject = TaskExportedEvent) {
  const extended = z
    .discriminatedUnion("type", [
      ...Event.options,
      event.openapi("TaskExportedEvent"),
    ])
    .openapi("Event");
  return z
    .object({ ...EventsPage.shape, data: z.array(extended) })
    .openapi("EventsPage");
}

const EventsPageWithTaskExported = eventsPageWithTaskExported();

test(
  "passes when the generated event response gains an event type with its own payload",
  comparingGeneratedResponses,
  () => {
    expect(
      breakingChangeIds(
        document(listEventsRoute, EventsPage),
        document(listEventsRoute, EventsPageWithTaskExported),
      ),
    ).toEqual([]);
  },
);

test(
  "fails when a new event type omits the shared seq field",
  comparingGeneratedResponses,
  () => {
    const head = eventsPageWithTaskExported(
      TaskExportedEvent.omit({ seq: true }),
    );
    expect(
      breakingChangeIds(
        document(listEventsRoute, EventsPage),
        document(listEventsRoute, head),
      ),
    ).toContain("response-property-one-of-added");
  },
);

test(
  "passes when an event type and an optional field on Task are added together",
  comparingGeneratedResponses,
  () => {
    const head = document(
      listEventsRoute,
      EventsPageWithTaskExported,
      z.object({ ...Task.shape, exportFormat: z.string().optional() }),
    );
    expect(head.components?.schemas?.Task).toMatchObject({
      properties: { exportFormat: { type: "string" } },
    });
    expect(
      breakingChangeIds(document(listEventsRoute, EventsPage), head),
    ).toEqual([]);
  },
);

test(
  "fails when an event type is added and a required field on Task is removed",
  comparingGeneratedResponses,
  () => {
    const findings = breakingChangeIds(
      document(listEventsRoute, EventsPage),
      document(
        listEventsRoute,
        EventsPageWithTaskExported,
        z.object(Task.shape).omit({ title: true }),
      ),
    );
    expect(findings).toContain("response-required-property-removed");
    expect(findings).not.toContain("response-property-one-of-added");
  },
);
