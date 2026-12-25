import {
  ActorId,
  type CreateWebhook,
  ProjectId,
  ProjectKey,
  problemType,
  type UpdateWebhook,
  type WebhookDelivery,
  WebhookId,
  type WebhookSubscription,
} from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { describe, expect, test } from "vitest";
import {
  deliveriesPageSize,
  deliveriesRefreshIn,
  eventOptions,
  eventOptionsWith,
  olderDeliveriesBefore,
  projectOptionsWith,
  prunedReplayOf,
  soonestDeliveriesRefreshMs,
  webhookBodyOf,
  webhookChangeOf,
  webhookKindOf,
  webhookStatusOf,
} from "./webhooks.ts";

function pruned(oldestSeq: unknown) {
  return new ProblemError({
    type: problemType("events-pruned"),
    title: "Retention already pruned the requested events",
    status: 410,
    oldestSeq,
  });
}

describe("prunedReplayOf", () => {
  test("a 410 events-pruned answer offers the oldest event the server kept", () => {
    expect(prunedReplayOf(pruned(42))).toEqual({ oldestSeq: 42 });
  });

  test("a 410 after retention removed every event offers no event", () => {
    expect(prunedReplayOf(pruned(null))).toEqual({ oldestSeq: null });
  });

  test("other failures are not a pruned range", () => {
    expect(
      prunedReplayOf(
        new ProblemError({
          type: problemType("not-found"),
          title: "Not found",
          status: 404,
        }),
      ),
    ).toBeNull();
    expect(prunedReplayOf(new Error("offline"))).toBeNull();
  });
});

describe("webhookStatusOf", () => {
  test("only a webhook stopped by the server explains why it stopped", () => {
    expect(webhookStatusOf(null)).toEqual({
      label: "Enabled",
      tone: "on",
      stoppedBecause: null,
    });
    expect(webhookStatusOf("paused")).toEqual({
      label: "Disabled",
      tone: "off",
      stoppedBecause: null,
    });
    expect(webhookStatusOf("failing").tone).toBe("stopped");
    expect(webhookStatusOf("failing").stoppedBecause).toMatch(
      /failed on every attempt/,
    );
    expect(webhookStatusOf("gone").stoppedBecause).toMatch(/410 Gone/);
  });
});

describe("eventOptions", () => {
  test("every event resource is offered as a glob", () => {
    expect(eventOptions.map(({ pattern }) => pattern)).toEqual(
      expect.arrayContaining(["task.*", "comment.*", "webhook.*", "actor.*"]),
    );
  });

  test("a pattern saved through the API that no option covers stays checkable", () => {
    const options = eventOptionsWith(["task.*", "task.created"], "legacy");
    expect(options.slice(eventOptions.length)).toEqual([
      { pattern: "task.created", label: "task.created" },
    ]);
  });

  test("a kind is offered the events it can send, and an event that a webhook already has stays checkable", () => {
    const all = eventOptions.map(({ pattern }) => pattern);
    const offered = (
      resource: WebhookSubscription["resource"],
      chosen: readonly string[] = [],
    ) => eventOptionsWith(chosen, resource).map(({ pattern }) => pattern);
    expect(offered("legacy")).toEqual(all);
    expect(offered("agent")).toEqual(all);
    expect(offered("workspace")).toEqual(
      all.filter((pattern) => pattern !== "agent.*"),
    );
    expect(offered("team")).toEqual(
      all.filter((pattern) => pattern !== "agent.*" && pattern !== "actor.*"),
    );
    expect(offered("team", ["actor.*", "task.*"])).toEqual([
      ...offered("team"),
      "actor.*",
    ]);
  });
});

describe("webhookBodyOf", () => {
  test("unchecked events and projects send every event of every project", () => {
    const form = new FormData();
    form.set("description", "Deploys");
    form.set("url", "https://hooks.example.test/resolay");
    expect(webhookBodyOf(form)).toEqual({
      description: "Deploys",
      url: "https://hooks.example.test/resolay",
      filter: { types: [], projectIds: [] },
    });
  });

  test("checked events and projects narrow the filter", () => {
    const form = new FormData();
    form.set("url", "https://hooks.example.test/resolay");
    form.append("types", "task.*");
    form.append("types", "comment.*");
    form.append("projectIds", "0195f3a4-0000-7000-8000-000000000001");
    expect(webhookBodyOf(form).filter).toEqual({
      types: ["task.*", "comment.*"],
      projectIds: ["0195f3a4-0000-7000-8000-000000000001"],
    });
  });

  test("the create form names the kind, and the team only for a team webhook", () => {
    const form = new FormData();
    form.set("url", "https://hooks.example.test/resolay");
    form.set("teamId", "0195f3a4-0000-7000-8000-000000000001");
    form.set("resource", "team");
    expect(webhookBodyOf(form)).toMatchObject({
      resource: "team",
      teamId: "0195f3a4-0000-7000-8000-000000000001",
      filter: { projectIds: [] },
    });
    form.set("resource", "workspace");
    const ofWorkspace = webhookBodyOf(form);
    expect(ofWorkspace).toMatchObject({ resource: "workspace" });
    expect(ofWorkspace).not.toHaveProperty("teamId");
  });
});

const delivery = (
  eventSeq: number,
  state: WebhookDelivery["state"] = "succeeded",
): WebhookDelivery => ({
  eventSeq,
  state,
  attempt: 1,
  nextAttemptAt: "2026-12-01T00:00:00.000Z",
  lastStatus: 200,
  lastError: null,
});

describe("deliveriesRefreshIn", () => {
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const refreshIn = (
    shown: WebhookDelivery[],
    awaitedSeq: number | null = null,
    sending = true,
  ) => deliveriesRefreshIn({ shown, awaitedSeq, sending, now });

  test("a delivery not yet attempted is refreshed soon, even while the dispatcher's claim pushes its next attempt out", () => {
    expect(
      refreshIn([
        {
          ...delivery(2, "pending"),
          attempt: 0,
          nextAttemptAt: "2026-12-01T00:01:00.000Z",
        },
      ]),
    ).toBe(soonestDeliveriesRefreshMs);
  });

  test("settled deliveries are not refreshed", () => {
    expect(refreshIn([delivery(2), delivery(1, "dead")])).toBe(false);
  });

  test("a pending delivery is refreshed at its next attempt, but not sooner than the floor", () => {
    expect(
      refreshIn([
        {
          ...delivery(2, "pending"),
          nextAttemptAt: "2026-12-01T00:05:00.000Z",
        },
        {
          ...delivery(1, "pending"),
          nextAttemptAt: "2026-12-01T00:30:00.000Z",
        },
      ]),
    ).toBe(5 * 60 * 1000);
    expect(refreshIn([delivery(2, "pending")])).toBe(
      soonestDeliveriesRefreshMs,
    );
  });

  test("a sent ping is awaited until its event is listed", () => {
    expect(refreshIn([delivery(2)], 3)).toBe(soonestDeliveriesRefreshMs);
    expect(refreshIn([delivery(3), delivery(2)], 3)).toBe(false);
  });

  test("a disabled webhook sends nothing, so its deliveries are not refreshed", () => {
    expect(refreshIn([delivery(2, "pending")], 3, false)).toBe(false);
  });
});

describe("projectOptionsWith", () => {
  test("a project saved in the filter that is no longer listed stays checkable", () => {
    const listed = {
      id: ProjectId.parse("0195f3a4-0000-7000-8000-000000000001"),
      name: "Acme",
      key: ProjectKey.parse("ACME"),
    };
    const gone = "0195f3a4-0000-7000-8000-000000000002";
    expect(projectOptionsWith([listed], [listed.id, gone])).toEqual([
      { id: listed.id, label: "Acme", detail: "ACME" },
      { id: gone, label: "A team you cannot see", detail: gone },
    ]);
  });
});

describe("webhookChangeOf", () => {
  const url = "https://receiver.example.test/";
  const [ownTeam, otherTeam] = [
    "0195f3a4-0000-7000-8000-000000000001",
    "0195f3a4-0000-7000-8000-000000000002",
  ].map((id) => ProjectId.parse(id)) as [ProjectId, ProjectId];
  const customHeaders = [{ name: "Authorization", value: "Bearer test" }];
  const opened: WebhookSubscription = {
    id: WebhookId.parse("0195f3a4-0000-7000-8000-000000000003"),
    resource: "legacy",
    teamId: null,
    ownerId: ActorId.parse("0195f3a4-0000-7000-8000-000000000004"),
    url,
    description: "Deploys",
    filter: {
      types: ["task.*", "comment.*"],
      projectIds: [ownTeam],
      involvesOwner: false,
    },
    customHeaders: [{ name: "Authorization" }],
    disabledReason: null,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  const current: WebhookSubscription = {
    ...opened,
    url: `${url}moved`,
    description: "Renamed",
    filter: {
      types: ["label.*"],
      projectIds: [otherTeam],
      involvesOwner: false,
    },
    customHeaders: [],
  };
  const untouched: CreateWebhook = {
    url,
    description: "Deploys",
    filter: { types: ["comment.*", "task.*"], projectIds: [ownTeam] },
  };

  test.each<[string, Partial<CreateWebhook>, UpdateWebhook]>([
    ["nothing", {}, {}],
    ["the label", { description: "" }, { description: "" }],
    ["the URL", { url: `${url}new` }, { url: `${url}new` }],
    ["the headers", { customHeaders }, { url, customHeaders }],
    ["the headers to none", { customHeaders: [] }, { url, customHeaders: [] }],
    [
      "the events",
      { filter: { types: [], projectIds: [ownTeam] } },
      { filter: { types: [], projectIds: [otherTeam] } },
    ],
    [
      "the teams",
      { filter: { types: ["task.*", "comment.*"], projectIds: [] } },
      { filter: { types: ["label.*"], projectIds: [] } },
    ],
  ])(
    "a form that changed %s sends only that and keeps what is stored now",
    (_field, entered, sent) => {
      expect(
        webhookChangeOf(opened, current, { ...untouched, ...entered }),
      ).toStrictEqual(sent);
    },
  );

  test("the form of a team webhook, which shows no teams, changes the events and keeps the team", () => {
    const ofTeam = { ...opened, resource: "team" as const, teamId: ownTeam };
    const entered = { ...untouched, filter: { types: [], projectIds: [] } };
    expect(webhookChangeOf(ofTeam, ofTeam, untouched)).toStrictEqual({});
    expect(webhookChangeOf(ofTeam, ofTeam, entered)).toStrictEqual({
      filter: { types: [], projectIds: [ownTeam] },
    });
  });

  test("each kind is named, a team webhook with its team and an older webhook with the teams of its filter", () => {
    const teams = [
      { id: ownTeam, name: "Engineering", key: ProjectKey.parse("ENG") },
      { id: otherTeam, name: "Operations", key: ProjectKey.parse("OPS") },
    ];
    const none = { ...opened.filter, projectIds: [] };
    const both = { ...opened.filter, projectIds: [ownTeam, otherTeam] };
    expect(
      [
        { ...opened, resource: "team" as const, teamId: ownTeam },
        { ...opened, resource: "workspace" as const, filter: none },
        { ...opened, resource: "agent" as const, filter: none },
        { ...opened, filter: none },
        { ...opened, filter: both },
      ].map((webhook) => webhookKindOf(webhook, teams)),
    ).toEqual([
      "Team webhook: Engineering",
      "Workspace webhook",
      "Agent's webhook",
      "Older webhook",
      "Older webhook: Engineering, Operations",
    ]);
  });

  test("an empty header list in a form opened without headers is no change", () => {
    expect(
      webhookChangeOf({ ...opened, customHeaders: [] }, opened, {
        ...untouched,
        customHeaders: [],
      }),
    ).toStrictEqual({});
  });
});

describe("olderDeliveriesBefore", () => {
  test("a full page pages on before its oldest event", () => {
    const page = Array.from({ length: deliveriesPageSize }, (_, index) =>
      delivery(500 - index),
    );
    expect(olderDeliveriesBefore(page)).toBe(500 - deliveriesPageSize + 1);
  });

  test("a short page is the last", () => {
    expect(olderDeliveriesBefore([delivery(3), delivery(2)])).toBeUndefined();
  });
});
