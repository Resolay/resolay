import {
  ActorId,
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
  type WebhookBody,
  webhookBodyOf,
  webhookChangeOf,
  webhookKindFrom,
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
  const notFound = new ProblemError({
    type: problemType("not-found"),
    title: "Not found",
    status: 404,
  });

  test.each([
    ["an events-pruned answer", pruned(42), { oldestSeq: 42 }],
    ["no event left", pruned(null), { oldestSeq: null }],
    ["another problem", notFound, null],
    ["another error", new Error("offline"), null],
  ])("reads %s", (_, error, replay) => {
    expect(prunedReplayOf(error)).toEqual(replay);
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
    expect(webhookKindFrom(form)).toEqual({
      resource: "team",
      teamId: "0195f3a4-0000-7000-8000-000000000001",
    });
    form.set("resource", "workspace");
    expect(webhookKindFrom(form)).toEqual({ resource: "workspace" });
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
    awaitedSeq: number | null,
    sending: boolean,
  ) => deliveriesRefreshIn({ shown, awaitedSeq, sending, now });

  const claimed = {
    ...delivery(2, "pending"),
    attempt: 0,
    nextAttemptAt: "2026-12-01T00:01:00.000Z",
  };
  const later = [
    {
      ...delivery(2, "pending"),
      nextAttemptAt: "2026-12-01T00:05:00.000Z",
    },
    {
      ...delivery(1, "pending"),
      nextAttemptAt: "2026-12-01T00:30:00.000Z",
    },
  ];
  const due = [delivery(2, "pending")];
  const soon = soonestDeliveriesRefreshMs;

  test.each<[string, WebhookDelivery[], number | null, boolean, unknown]>([
    ["a delivery not yet attempted", [claimed], null, true, soon],
    [
      "settled deliveries",
      [delivery(2), delivery(1, "dead")],
      null,
      true,
      false,
    ],
    ["the next attempt", later, null, true, 5 * 60 * 1000],
    ["an attempt already due", due, null, true, soon],
    ["a ping not yet listed", [delivery(2)], 3, true, soon],
    ["a listed ping", [delivery(3), delivery(2)], 3, true, false],
    ["a disabled webhook", due, 3, false, false],
  ])("for %s", (_, shown, awaitedSeq, sending, wait) => {
    expect(refreshIn(shown, awaitedSeq, sending)).toBe(wait);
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
  const untouched: WebhookBody = {
    url,
    description: "Deploys",
    filter: { types: ["comment.*", "task.*"], projectIds: [ownTeam] },
  };

  test.each<[string, Partial<WebhookBody>, UpdateWebhook]>([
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
