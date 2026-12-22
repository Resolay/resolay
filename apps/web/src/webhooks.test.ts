import {
  ProjectId,
  ProjectKey,
  problemType,
  type WebhookDelivery,
  webhookCustomHeadersMax,
} from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { describe, expect, test } from "vitest";
import {
  customHeaderErrorsOf,
  customHeadersBodyOf,
  deliveriesPageSize,
  deliveriesRefreshIn,
  eventOptions,
  eventOptionsWith,
  keepHeaders,
  olderDeliveriesBefore,
  projectOptionsWith,
  prunedReplayOf,
  soonestDeliveriesRefreshMs,
  webhookBodyOf,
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
    const options = eventOptionsWith(["task.*", "task.created"]);
    expect(options.slice(eventOptions.length)).toEqual([
      { pattern: "task.created", label: "task.created" },
    ]);
  });
});

describe("webhookBodyOf", () => {
  test("unchecked events and projects send every event of every project", () => {
    const form = new FormData();
    form.set("description", "Deploys");
    form.set("url", "https://hooks.example.test/resolay");
    expect(webhookBodyOf(form, keepHeaders)).toEqual({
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
    expect(webhookBodyOf(form, keepHeaders).filter).toEqual({
      types: ["task.*", "comment.*"],
      projectIds: ["0195f3a4-0000-7000-8000-000000000001"],
    });
  });

  test("a closed headers editor sends no customHeaders, so the server keeps the stored ones while the URL stays", () => {
    const form = headerRows(["X-Fake-Token", "fake-value"]);
    form.set("url", "https://hooks.example.test/resolay");
    expect(webhookBodyOf(form, keepHeaders)).not.toHaveProperty(
      "customHeaders",
    );
  });
});

function headerRows(...rows: [name: string, value: string][]): FormData {
  const form = new FormData();
  for (const [name, value] of rows) {
    form.append("customHeaderName", name);
    form.append("customHeaderValue", value);
  }
  return form;
}

describe("customHeadersBodyOf", () => {
  const rows = headerRows(
    ["X-Fake-Token", "fake-token-value"],
    ["X-Tenant", "fake-tenant"],
  );

  test("replacing sends every row in the order shown, pairing each name with its value", () => {
    expect(
      customHeadersBodyOf(rows, { kind: "replace", rows: [3, 1] }),
    ).toEqual({
      customHeaders: [
        { name: "X-Fake-Token", value: "fake-token-value" },
        { name: "X-Tenant", value: "fake-tenant" },
      ],
    });
  });

  test("removing sends an empty list, whatever the form holds", () => {
    expect(customHeadersBodyOf(rows, { kind: "remove" })).toEqual({
      customHeaders: [],
    });
  });

  test("keeping sends nothing", () => {
    expect(customHeadersBodyOf(rows, keepHeaders)).toEqual({});
  });
});

describe("customHeaderErrorsOf", () => {
  test("valid headers and a closed editor have no errors", () => {
    expect(
      customHeaderErrorsOf([{ name: "Authorization", value: "Bearer fake" }]),
    ).toEqual(new Map());
    expect(customHeaderErrorsOf(undefined)).toEqual(new Map());
  });

  test("each problem is reported at the field it belongs to", () => {
    const errors = customHeaderErrorsOf([
      { name: "Content-Type", value: "text/plain" },
      { name: "X-Fake", value: " padded" },
      { name: "x-fake", value: "fake" },
      { name: "Has Space", value: "fake" },
    ]);
    expect([...errors.keys()].sort()).toEqual([
      "/customHeaders/0/name",
      "/customHeaders/1/value",
      "/customHeaders/2/name",
      "/customHeaders/3/name",
    ]);
    expect(errors.get("/customHeaders/0/name")).toBe(
      "The server sets this header itself.",
    );
    expect(errors.get("/customHeaders/2/name")).toBe(
      "Another header in this list has the same name. Case does not count.",
    );
  });

  test("more headers than a webhook sends is reported on the list", () => {
    const tooMany = Array.from(
      { length: webhookCustomHeadersMax + 1 },
      (_, index) => ({ name: `X-Fake-${index}`, value: "fake" }),
    );
    expect([...customHeaderErrorsOf(tooMany).keys()]).toEqual([
      "/customHeaders",
    ]);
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
      { id: gone, label: "A deleted team", detail: gone },
    ]);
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
