import type { ActorId, Event } from "@resolay/schema";
import { Webhook, WebhookVerificationError } from "standardwebhooks";
import { describe, expect, expectTypeOf, test } from "vitest";
import { ZodError } from "zod";
import { readWebhook, verifyWebhook } from "../src/index.ts";

const secret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;

const ids = {
  event: "0190f6a0-0000-7000-8000-000000000001",
  agent: "0190f6a0-0000-7000-8000-000000000002",
  person: "0190f6a0-0000-7000-8000-000000000003",
  project: "0190f6a0-0000-7000-8000-000000000004",
  task: "0190f6a0-0000-7000-8000-000000000005",
  comment: "0190f6a0-0000-7000-8000-000000000006",
};
const at = "2026-12-06T10:00:00.000Z";

const progress = {
  id: ids.event,
  seq: 7,
  occurredAt: at,
  actor: { id: ids.agent, kind: "agent" },
  subject: { type: "comment", id: ids.comment },
  taskId: ids.task,
  projectId: ids.project,
  schemaVersion: 1,
  type: "comment.created",
  data: {
    object: {
      id: ids.comment,
      taskId: ids.task,
      authorId: ids.agent,
      parentId: null,
      body: "Parsing the fixtures, @ada.",
      createdAt: at,
      editedAt: null,
      deletedAt: null,
      type: "agent_progress",
      changeId: null,
      resolvedById: null,
      resolvedAt: null,
    },
    mentions: [ids.person],
  },
};

function signed(payload: string, sentAt = new Date()) {
  return {
    "webhook-id": "msg_1",
    "webhook-timestamp": String(Math.floor(sentAt.getTime() / 1000)),
    "webhook-signature": new Webhook(secret).sign("msg_1", sentAt, payload),
  };
}

describe("verifyWebhook", () => {
  test("returns the event, whose data narrows by its type", () => {
    const payload = JSON.stringify(progress);
    const event = verifyWebhook(payload, signed(payload), secret);
    expectTypeOf(event).toEqualTypeOf<Event>();
    expectTypeOf<Event["data"]>().not.toHaveProperty("mentions");
    if (event.type !== "comment.created") throw new Error(event.type);
    expectTypeOf(event.data.mentions).toEqualTypeOf<ActorId[]>();
    expect(event).toEqual(progress);
  });

  test("takes the headers as a Headers object too", () => {
    const payload = JSON.stringify(progress);
    const event = verifyWebhook(payload, new Headers(signed(payload)), secret);
    expect(event.id).toBe(ids.event);
  });

  test("rejects a body changed after signing", () => {
    const payload = JSON.stringify(progress);
    const tampered = JSON.stringify({
      ...progress,
      data: { ...progress.data, mentions: [] },
    });
    expect(() => verifyWebhook(tampered, signed(payload), secret)).toThrow(
      WebhookVerificationError,
    );
  });

  test("rejects a timestamp more than five minutes old", () => {
    const payload = JSON.stringify(progress);
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
    expect(() =>
      verifyWebhook(payload, signed(payload, tenMinutesAgo), secret),
    ).toThrow(WebhookVerificationError);
  });

  test("rejects a signed body that is not an event", () => {
    const payload = JSON.stringify({ ...progress, type: "task.exploded" });
    expect(() => verifyWebhook(payload, signed(payload), secret)).toThrow(
      ZodError,
    );
  });
});

describe("readWebhook", () => {
  const unknown = {
    ...progress,
    subject: { type: "volcano", id: ids.comment },
    type: "volcano.exploded",
    data: { lava: ["hot"] },
  };

  test("returns an event of a known type, whose data narrows by its type", () => {
    const payload = JSON.stringify(progress);
    const received = readWebhook(payload, signed(payload), secret);
    if (!received.known) throw new Error(received.event.type);
    expectTypeOf(received.event).toEqualTypeOf<Event>();
    expect(received.event).toEqual(progress);
  });

  test("returns an event of an unknown type with its type and data", () => {
    const payload = JSON.stringify(unknown);
    expect(readWebhook(payload, new Headers(signed(payload)), secret)).toEqual({
      known: false,
      event: unknown,
    });
  });

  test("rejects an unknown type with a wrong signature", () => {
    const payload = JSON.stringify(unknown);
    const headers = signed(JSON.stringify(progress));
    expect(() => readWebhook(payload, headers, secret)).toThrow(
      WebhookVerificationError,
    );
  });

  test.each([
    ["an unknown type with a broken envelope", { ...unknown, actor: null }],
    ["an unknown type without data", { ...unknown, data: undefined }],
    ["a known type with broken data", { ...progress, data: {} }],
    ["a body without a type", { ...unknown, type: undefined }],
  ])("rejects %s", (_, body) => {
    const payload = JSON.stringify(body);
    expect(() => readWebhook(payload, signed(payload), secret)).toThrow(
      ZodError,
    );
  });
});
