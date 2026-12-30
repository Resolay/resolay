import { randomUUID } from "node:crypto";
import {
  Event,
  WebhookDelivery,
  WebhookSubscription,
  WebhookWithSecret,
} from "@resolay/schema";
import { Webhook } from "standardwebhooks";
import { describe, expect, onTestFinished, test } from "vitest";
import { database } from "../src/db/client.ts";
import {
  dispatchOnce,
  fanOut,
  maxAttempts,
  pollIntervalMs,
  retryDelaysSeconds,
  sendDue,
  startDispatcher,
} from "../src/events/dispatcher.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import {
  newEvent,
  systemActor,
  transactWithEvents,
} from "../src/events/log.ts";
import { appFor, type Credentials, dispatcherFor, send } from "./client.ts";
import { closePool } from "./database.ts";
import {
  expectExpiredClaimIgnored,
  expectLeaseExpiresWhileBlocked,
  expectLostClaimBeforeSend,
  expectLostClaimDuringSend,
  expectNoRequestAfterReceiverChange,
  expectReceiverLockedFirst,
  expectRefusedSendsExhaustRetries,
  expectStalledWorkerLeavesLaterDeliveryIntact,
  sendDueWhileMembershipsFail,
} from "./delivery-claims.ts";
import { holdDispatcherPoll } from "./dispatcher-poll.ts";
import {
  addUser,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { type Received, startReceiver } from "./receiver.ts";
import { inEvents, newTask, patchTask, written } from "./task-fixtures.ts";

async function subscribe(
  workspace: Workspace,
  url: string,
  types: string[] = [],
  as: Credentials = workspace.admin,
  projectIds: string[] = [],
): Promise<WebhookWithSecret> {
  return addOlderWebhook(workspace, as, { url, filter: { types, projectIds } });
}

async function appendNonActorEvent(workspace: Workspace) {
  const db = database(workspace.pool);
  const system = await systemActor(db);
  const id = randomUUID();
  await transactWithEvents(db, async () => ({
    result: undefined,
    events: [
      newEvent(
        "webhook.disabled",
        system,
        { type: "webhook", id },
        {
          object: { id, ownerId: system.id, disabledReason: "paused" },
        },
      ),
    ],
  }));
}

function verified(secret: string, delivery: Received): Event {
  const headers = Object.fromEntries(
    Object.entries(delivery.headers).map(([key, value]) => [
      key,
      String(value),
    ]),
  );
  return Event.parse(new Webhook(secret).verify(delivery.body, headers));
}

async function makeDue(workspace: Workspace) {
  await workspace.pool.query(
    "UPDATE webhook_delivery SET next_attempt_at = now() WHERE state = 'pending'",
  );
}

const internalError =
  "An internal error stopped this attempt. The server log has the details.";

async function setAttempts(workspace: Workspace, attempts: number) {
  await workspace.pool.query("UPDATE webhook_delivery SET attempt = $1", [
    attempts,
  ]);
}

async function deliveries(workspace: Workspace, id: string) {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/webhooks/${id}/deliveries`,
    { as: workspace.admin },
  );
  return (sent.body as { data: unknown[] }).data.map((row) =>
    WebhookDelivery.parse(row),
  );
}

async function subscription(workspace: Workspace, id: string) {
  const sent = await send(workspace.app, "GET", `/api/v1/webhooks/${id}`, {
    as: workspace.admin,
  });
  return WebhookSubscription.parse(sent.body);
}

describe("webhook delivery", () => {
  test("webhook filters accept 100 event patterns and project IDs and refuse 101 or a pattern over 128 characters with 400", async () => {
    const workspace = await setUpWorkspace();
    onTestFinished(() => closePool(workspace.pool));
    const url = "http://127.0.0.1/hook";
    const pattern = "actor.".padEnd(128, "x");
    const types = Array<string>(100).fill(pattern);
    const projectIds = Array.from({ length: 100 }, () => randomUUID());
    const submit = (method: string, path: string, filter: unknown) =>
      send(workspace.app, method, path, {
        as: workspace.admin,
        body: {
          url,
          filter,
          ...(method === "POST" && { resource: "workspace" }),
        },
      });
    const path = "/api/v1/webhooks";
    expect((await submit("POST", path, { types })).status).toBe(201);
    const older = await subscribe(workspace, url);
    const hookPath = `${path}/${older.id}`;
    expect(
      (await submit("PATCH", hookPath, { types, projectIds })).status,
    ).toBe(200);
    const cases = [
      {
        filter: {
          types: [...types, "actor.*"],
          projectIds: [...projectIds, randomUUID()],
        },
        pointers: ["/filter/types", "/filter/projectIds"],
      },
      { filter: { types: [`${pattern}x`] }, pointers: ["/filter/types/0"] },
    ];
    await Promise.all(
      cases.flatMap(({ filter, pointers }) =>
        [submit("POST", path, filter), submit("PATCH", hookPath, filter)].map(
          async (sent) => {
            const refused = await sent;
            expect(refused.status, JSON.stringify(refused.body)).toBe(400);
            expect(refused.body).toMatchObject({
              type: "urn:resolay:problem:validation",
              errors: expect.arrayContaining(
                pointers.map((pointer) => expect.objectContaining({ pointer })),
              ),
            });
          },
        ),
      ),
    );
  });

  test("a 410 locks the webhook receiver before the delivery so deletion can cascade", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    await subscribe(workspace, receiver.url);
    await addUser(workspace, "mia");
    await expectReceiverLockedFirst(workspace, "webhook_delivery", receiver);
  });

  test.each(["renewal", 204, 500, 410] as const)(
    "webhook %s checks expiry after locking the delivery even when the blocker rolls back",
    async (operation) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      const hook = await subscribe(workspace, receiver.url);
      await addUser(workspace, "mia");
      await expectLeaseExpiresWhileBlocked(
        workspace,
        "webhook_delivery",
        receiver,
        operation,
      );
      expect(
        (await subscription(workspace, hook.id)).disabledReason,
      ).toBeNull();
    },
  );

  test.each([204, 500, 410, "exception"] as const)(
    "an expired matching webhook lease cannot record %s or disable the receiver",
    async (outcome) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      const hook = await subscribe(workspace, receiver.url);
      await addUser(workspace, "mia");
      await expectExpiredClaimIgnored(
        workspace,
        "webhook_delivery",
        receiver,
        outcome,
      );
      expect(
        (await subscription(workspace, hook.id)).disabledReason,
      ).toBeNull();
    },
  );

  test("a webhook claim lost before sending makes no request", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    await subscribe(workspace, receiver.url);
    await addUser(workspace, "mia");
    await expectLostClaimBeforeSend(workspace, "webhook_delivery", receiver);
  });

  test.each(["it is paused", "its owner is deactivated"] as const)(
    "a webhook gets no request when %s after its delivery was claimed, and gets the delivery once that is undone",
    async (change) => {
      const workspace = await setUpWorkspace();
      const ada = await addUser(workspace, "ada", "admin");
      const receiver = await startReceiver();
      const hook = await subscribe(
        workspace,
        receiver.url,
        [],
        ada.credentials,
      );
      await addUser(workspace, "mia");
      const set = (undone: boolean) =>
        change === "it is paused"
          ? send(workspace.app, "PATCH", `/api/v1/webhooks/${hook.id}`, {
              as: ada.credentials,
              body: { disabledReason: undone ? null : "paused" },
            })
          : send(workspace.app, "PATCH", `/api/v1/users/${ada.id}`, {
              as: workspace.admin,
              body: { deactivated: !undone },
            });
      await expectNoRequestAfterReceiverChange(workspace, receiver, async () =>
        expect((await set(false)).status).toBe(200),
      );
      const firstDelivery = async () =>
        (
          await workspace.pool.query(
            "SELECT state, attempt, last_error FROM webhook_delivery WHERE subscription_id = $1 ORDER BY event_seq LIMIT 1",
            [hook.id],
          )
        ).rows[0];
      expect(await firstDelivery()).toMatchObject({
        state: "pending",
        attempt: 0,
        last_error: null,
      });
      expect((await set(true)).status).toBe(200);
      await makeDue(workspace);
      await dispatchOnce(dispatcherFor(workspace));
      expect(await firstDelivery()).toMatchObject({
        state: "succeeded",
        attempt: 1,
      });
    },
  );

  test("a webhook worker stalled past its renewed lease writes no request and preserves the later claim's success", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    await subscribe(workspace, receiver.url);
    await addUser(workspace, "mia");
    await expectStalledWorkerLeavesLaterDeliveryIntact(
      workspace,
      "webhook_delivery",
      receiver,
    );
  });

  test("webhook send budget refusals use retry backoff and disable the subscription at exhaustion", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    await addUser(workspace, "mia");
    await expectRefusedSendsExhaustRetries(
      workspace,
      "webhook_delivery",
      receiver,
      retryDelaysSeconds,
    );
    expect((await subscription(workspace, hook.id)).disabledReason).toBe(
      "failing",
    );
  });

  test.each([200, 500, 410])(
    "a stale webhook reply of %i cannot change the new claim or disable its receiver",
    async (status) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      const hook = await subscribe(workspace, receiver.url);
      await addUser(workspace, "mia");
      await expectLostClaimDuringSend(
        workspace,
        "webhook_delivery",
        receiver,
        status,
      );
      expect(
        (await subscription(workspace, hook.id)).disabledReason,
      ).toBeNull();
    },
  );

  test("deliveries verify with the standardwebhooks package and carry the Resolay headers", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    const [delivery] = await receiver.waitFor(1);
    const event = verified(hook.secret, delivery as Received);
    expect(event.type).toBe("actor.created");
    expect(delivery?.headers).toMatchObject({
      "content-type": "application/json",
      "user-agent": "Resolay-Webhooks/1",
      "webhook-id": event.id,
      "resolay-event-type": "actor.created",
      "resolay-event-seq": String(event.seq),
      "resolay-prev-seq": "0",
      "resolay-delivery-attempt": "1",
    });
  });

  test("a subscription starts at the head, and resolay-prev-seq chains the events it matched", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    await appendNonActorEvent(workspace);
    const hook = await subscribe(workspace, receiver.url, ["actor.*"]);
    await addUser(workspace, "mia");
    await appendNonActorEvent(workspace);
    await addUser(workspace, "noah");
    await dispatchOnce(dispatcherFor(workspace));
    const received = await receiver.waitFor(2);
    const events = received
      .map((delivery) => verified(hook.secret, delivery))
      .sort((a, b) => a.seq - b.seq);
    expect(events.map((event) => event.type)).toEqual([
      "actor.created",
      "actor.created",
    ]);
    const prevBySeq = Object.fromEntries(
      received.map((d) => [
        d.headers["resolay-event-seq"],
        d.headers["resolay-prev-seq"],
      ]),
    );
    expect(prevBySeq[String(events[0]?.seq)]).toBe("0");
    expect(prevBySeq[String(events[1]?.seq)]).toBe(String(events[0]?.seq));
  });

  test("task webhooks carry the project link and report its previous value only when it changes", async () => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const source = await createProject(workspace, admin, "SOURCE");
    const target = await createProject(workspace, admin, "TARGET");
    const item = result(
      await outcomes(workspace, admin).create({
        name: "Release",
        leadTeamId: source.id,
      }),
      201,
    );
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url, [
      "task.created",
      "task.updated",
    ]);
    const member = await addUser(
      workspace,
      "reader",
      "admin",
      "reader@example.test",
    );
    await setMember(workspace, target.key, member.id);
    const destination = await startReceiver();
    const destinationHook = await subscribe(
      workspace,
      destination.url,
      ["task.created", "task.updated"],
      member.credentials,
      [target.id],
    );
    const created = await newTask(workspace, admin, {
      projectId: source.id,
      title: "Release task",
      outcomeId: item.id,
    });
    const { task: renamed } = written(
      await patchTask(workspace, admin, created.id, { title: "New title" }),
    );
    const { task: moved } = written(
      await patchTask(workspace, admin, created.id, { projectId: target.id }),
    );
    await fanOut(database(workspace.pool));
    const demoted = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${member.id}`,
      { as: admin, body: { role: "member" } },
    );
    expect(demoted.status).toBe(200);
    await dispatchOnce(dispatcherFor(workspace));
    const received = await receiver.waitFor(3);
    const delivered = received
      .map((delivery) => ({
        seq: verified(hook.secret, delivery).seq,
        payload: JSON.parse(delivery.body),
      }))
      .sort((a, b) => a.seq - b.seq)
      .map(({ payload }) => payload);
    expect(delivered).toEqual([
      {
        id: expect.any(String),
        seq: expect.any(Number),
        type: "task.created",
        occurredAt: expect.any(String),
        actor: { id: created.creatorId, kind: "human" },
        subject: { type: "task", id: created.id },
        projectId: source.id,
        teamId: source.id,
        taskId: created.id,
        schemaVersion: 1,
        data: {
          object: { ...inEvents(created), teamId: source.id },
          mentions: [],
        },
      },
      expect.objectContaining({
        type: "task.updated",
        projectId: source.id,
        teamId: source.id,
        data: {
          object: { ...inEvents(renamed), teamId: source.id },
          previous: { title: created.title },
        },
      }),
      expect.objectContaining({
        type: "task.updated",
        projectId: target.id,
        teamId: target.id,
        data: {
          object: { ...inEvents(moved), teamId: target.id },
          previous: expect.objectContaining({
            projectId: source.id,
            identifier: created.identifier,
            outcomeId: item.id,
          }),
        },
      }),
    ]);
    const [only] = await destination.waitFor(1);
    if (!only) throw new Error("Missing destination delivery");
    expect(only.body).not.toContain(item.id);
    verified(destinationHook.secret, only);
    expect(JSON.parse(only.body)).toMatchObject({
      type: "task.updated",
      projectId: target.id,
      teamId: target.id,
      data: {
        object: { ...inEvents(moved), teamId: target.id },
        previous: { outcomeId: null },
      },
    });
    expect(created.outcomeId).toBe(item.id);
    expect(moved.outcomeId).toBeNull();
  });

  test("a failed attempt is retried with the same webhook-id until it succeeds", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    receiver.respondWith([{ status: 500 }, { status: 503 }]);
    await addUser(workspace, "mia");
    const deps = dispatcherFor(workspace);
    await dispatchOnce(deps);
    const [first] = await deliveries(workspace, hook.id);
    expect(first).toMatchObject({
      state: "pending",
      attempt: 1,
      lastStatus: 500,
    });
    const wait = (Date.parse(first?.nextAttemptAt ?? "") - Date.now()) / 1000;
    expect(wait).toBeGreaterThan(retryDelaysSeconds[0] * 0.8 - 1);
    await dispatchOnce(deps);
    expect(receiver.received).toHaveLength(1);
    await makeDue(workspace);
    await dispatchOnce(deps);
    await makeDue(workspace);
    await dispatchOnce(deps);
    const received = await receiver.waitFor(3);
    expect(received.map((d) => d.headers["resolay-delivery-attempt"])).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(new Set(received.map((d) => d.headers["webhook-id"])).size).toBe(1);
    const [last] = await deliveries(workspace, hook.id);
    expect(last).toMatchObject({ state: "succeeded", attempt: 3 });
  });

  test("Retry-After on 429 delays the next attempt beyond the schedule", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    receiver.respondWith([{ status: 429, headers: { "retry-after": "600" } }]);
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    const [delivery] = await deliveries(workspace, hook.id);
    const wait =
      (Date.parse(delivery?.nextAttemptAt ?? "") - Date.now()) / 1000;
    expect(wait).toBeGreaterThan(590);
  });

  test("410 Gone disables the subscription and appends webhook.disabled", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    receiver.respondWith([{ status: 410 }]);
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    expect((await subscription(workspace, hook.id)).disabledReason).toBe(
      "gone",
    );
    const events = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=webhook.disabled",
      {
        as: workspace.admin,
      },
    );
    expect(events.body).toMatchObject({
      data: [{ data: { object: { id: hook.id, disabledReason: "gone" } } }],
    });
  });

  test("ten failed attempts mark the delivery dead and the subscription failing", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    receiver.respondWith(Array(maxAttempts).fill({ status: 500 }));
    await addUser(workspace, "mia");
    const deps = dispatcherFor(workspace);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await makeDue(workspace);
      await dispatchOnce(deps);
    }
    expect(receiver.received).toHaveLength(10);
    const [delivery] = await deliveries(workspace, hook.id);
    expect(delivery).toMatchObject({ state: "dead", attempt: 10 });
    expect((await subscription(workspace, hook.id)).disabledReason).toBe(
      "failing",
    );
  });

  test.each([
    { answer: 410, failedBefore: 0 },
    { answer: 410, failedBefore: maxAttempts - 1 },
    { answer: 500, failedBefore: maxAttempts - 1 },
  ])(
    "a $answer after $failedBefore failed attempts, from a URL that is replaced while it answers, leaves the subscription on and the delivery goes to the new URL",
    async ({ answer, failedBefore }) => {
      const workspace = await setUpWorkspace();
      const before = await startReceiver();
      const after = await startReceiver();
      const hook = await subscribe(workspace, before.url);
      await addUser(workspace, "mia");
      const deps = dispatcherFor(workspace);
      await fanOut(deps.db);
      await setAttempts(workspace, failedBefore);
      before.respondWith([
        {
          status: answer,
          beforeReplying: async () => {
            const moved = await send(
              workspace.app,
              "PATCH",
              `/api/v1/webhooks/${hook.id}`,
              { as: workspace.admin, body: { url: after.url } },
            );
            expect(moved.status).toBe(200);
          },
        },
      ]);
      await sendDue(deps);
      expect(before.received).toHaveLength(1);
      expect(await subscription(workspace, hook.id)).toMatchObject({
        url: after.url,
        disabledReason: null,
      });
      expect(await deliveries(workspace, hook.id)).toMatchObject([
        { state: "pending", attempt: failedBefore, lastStatus: answer },
      ]);

      expect(await sendDue(deps)).toBe(0);
      await makeDue(workspace);
      await sendDue(deps);
      expect(after.received).toHaveLength(1);
      expect(await deliveries(workspace, hook.id)).toMatchObject([
        { state: "succeeded", attempt: failedBefore + 1 },
      ]);
    },
  );

  test.each([
    "url = 'http://127.0.0.1/new'",
    "signing_secret = 'rotated'",
    `custom_headers = '[{"name": "X-Key", "sealedValue": "c2VhbGVk"}]'`,
  ])(
    "a 410 that waits on a save of %s leaves the subscription on",
    async (change) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      const hook = await subscribe(workspace, receiver.url);
      await addUser(workspace, "mia");
      const deps = dispatcherFor(workspace);
      await fanOut(deps.db);
      const mover = await heldTransaction(workspace);
      await mover.query(`UPDATE webhook_subscription SET ${change}`);
      receiver.respondWith([{ status: 410 }]);
      const sending = sendDue(deps);
      settledBeforeTeardown(sending);
      await untilWaitingOnALock(workspace, {
        waiters: [sending],
        blockedBy: mover.pid,
      });
      await mover.end("COMMIT");
      await sending;
      expect(
        (await subscription(workspace, hook.id)).disabledReason,
      ).toBeNull();
      expect(await deliveries(workspace, hook.id)).toMatchObject([
        { state: "pending", attempt: 0, lastStatus: 410 },
      ]);
    },
  );

  test.each([0, maxAttempts - 1])(
    "a failure inside the server after %i failed attempts does not count as an attempt",
    async (failedBefore) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      const hook = await subscribe(workspace, receiver.url);
      await addUser(workspace, "mia");
      const deps = dispatcherFor(workspace);
      await fanOut(deps.db);
      await setAttempts(workspace, failedBefore);
      expect(await sendDueWhileMembershipsFail(workspace)).toBe(1);
      expect(receiver.received).toHaveLength(0);
      expect(await deliveries(workspace, hook.id)).toMatchObject([
        {
          state: "pending",
          attempt: failedBefore,
          lastStatus: null,
          lastError: internalError,
        },
      ]);
      expect(
        (await subscription(workspace, hook.id)).disabledReason,
      ).toBeNull();

      expect(await sendDue(deps)).toBe(0);
      await makeDue(workspace);
      await sendDue(deps);
      expect(receiver.received).toHaveLength(1);
      expect(await deliveries(workspace, hook.id)).toMatchObject([
        { state: "succeeded", attempt: failedBefore + 1, lastError: null },
      ]);
    },
  );

  test("a database failure while an answer is recorded shows no query and no stored secret", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    await send(workspace.app, "PATCH", `/api/v1/webhooks/${hook.id}`, {
      as: workspace.admin,
      body: {
        url: receiver.url,
        customHeaders: [{ name: "Authorization", value: "Bearer gateway" }],
      },
    });
    const { rows } = await workspace.pool.query(
      "SELECT signing_secret, custom_headers FROM webhook_subscription",
    );
    await addUser(workspace, "mia");
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    receiver.respondWith([
      {
        status: 410,
        beforeReplying: async () => {
          await workspace.pool.query(
            "ALTER TABLE webhook_subscription RENAME TO webhook_subscription_offline",
          );
        },
      },
    ]);
    expect(await sendDue(deps)).toBe(1);
    await workspace.pool.query(
      "ALTER TABLE webhook_subscription_offline RENAME TO webhook_subscription",
    );
    expect(receiver.received).toHaveLength(1);
    const [delivery] = await deliveries(workspace, hook.id);
    const shown = String(delivery?.lastError);
    expect(shown).not.toMatch(/params:|select /i);
    expect(shown).not.toContain(rows[0].custom_headers[0].sealedValue);
    expect(shown).not.toContain(String(rows[0].signing_secret));
    expect(delivery).toMatchObject({
      state: "pending",
      attempt: 0,
      lastStatus: null,
      lastError: internalError,
    });
    expect(await sendDue(deps)).toBe(0);
    expect((await subscription(workspace, hook.id)).disabledReason).toBeNull();
  });

  test("a paused subscription sends nothing, then resumes from where fan-out stopped", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    await send(workspace.app, "PATCH", `/api/v1/webhooks/${hook.id}`, {
      as: workspace.admin,
      body: { disabledReason: "paused" },
    });
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toHaveLength(0);
    await send(workspace.app, "PATCH", `/api/v1/webhooks/${hook.id}`, {
      as: workspace.admin,
      body: { disabledReason: null },
    });
    await dispatchOnce(dispatcherFor(workspace));
    const received = await receiver.waitFor(1);
    expect(verified(hook.secret, received[0] as Received).type).toBe(
      "actor.created",
    );
  });

  test("during a rotation each delivery is signed by both secrets", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    const rotated = WebhookWithSecret.parse(
      (
        await send(
          workspace.app,
          "POST",
          `/api/v1/webhooks/${hook.id}/rotate-secret`,
          {
            as: workspace.admin,
          },
        )
      ).body,
    );
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    const [delivery] = await receiver.waitFor(1);
    expect(
      String(delivery?.headers["webhook-signature"]).split(" "),
    ).toHaveLength(2);
    expect(verified(hook.secret, delivery as Received).type).toBe(
      "actor.created",
    );
    expect(verified(rotated.secret, delivery as Received).type).toBe(
      "actor.created",
    );
  });

  test("ping reaches only the pinged subscription", async () => {
    const workspace = await setUpWorkspace();
    const pinged = await startReceiver();
    const other = await startReceiver();
    const hook = await subscribe(workspace, pinged.url);
    await subscribe(workspace, other.url);
    const sent = await send(
      workspace.app,
      "POST",
      `/api/v1/webhooks/${hook.id}/ping`,
      {
        as: workspace.admin,
      },
    );
    expect(sent.status).toBe(202);
    await dispatchOnce(dispatcherFor(workspace));
    const [delivery] = await pinged.waitFor(1);
    expect(verified(hook.secret, delivery as Received).type).toBe(
      "webhook.ping",
    );
    expect(other.received).toHaveLength(0);
  });

  test("mixed replay waits for a 410 on the receiver, then locks deliveries in ascending ID order", async () => {
    const workspace = await setUpWorkspace();
    const deps = dispatcherFor(workspace);
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    const ping = async () => {
      const sent = await send(
        workspace.app,
        "POST",
        `/api/v1/webhooks/${hook.id}/ping`,
        {
          as: workspace.admin,
        },
      );
      expect(sent.status).toBe(202);
      return (sent.body as { seq: number }).seq;
    };
    const first = await ping();
    await dispatchOnce(deps);
    const second = await ping();
    await fanOut(deps.db);
    const missing = await ping();

    const later = await heldTransaction(workspace);
    const lockDelivery =
      "SELECT event_seq FROM webhook_delivery WHERE event_seq = $1 FOR UPDATE";
    receiver.respondWith([
      {
        status: 410,
        beforeReplying: async () => {
          await later.query(lockDelivery, [second]);
        },
      },
    ]);
    const recording = sendDue(deps);
    settledBeforeTeardown(recording);
    await untilWaitingOnALock(workspace, {
      waiters: [recording],
      blockedBy: later.pid,
    });

    const replay = send(
      workspace.app,
      "POST",
      `/api/v1/webhooks/${hook.id}/replay`,
      {
        as: workspace.admin,
        body: { fromSeq: first, toSeq: missing },
      },
    );
    settledBeforeTeardown(replay);
    await untilWaitingOnALock(workspace, {
      waiters: [recording, replay],
      atLeast: 2,
    });
    const earlier = await heldTransaction(workspace);
    await earlier.query(`${lockDelivery} NOWAIT`, [first]);
    await later.end("ROLLBACK");
    expect(await recording).toBe(1);
    await untilWaitingOnALock(workspace, {
      waiters: [replay],
      blockedBy: earlier.pid,
    });
    expect(
      (await workspace.pool.query(`${lockDelivery} NOWAIT`, [second])).rowCount,
    ).toBe(1);
    await earlier.end("ROLLBACK");
    expect(await replay).toMatchObject({ status: 202, body: { queued: 3 } });
    expect((await subscription(workspace, hook.id)).disabledReason).toBe(
      "gone",
    );
    expect(await deliveries(workspace, hook.id)).toMatchObject(
      [missing, second, first].map((eventSeq) => ({
        eventSeq,
        state: "pending",
        attempt: 0,
        lastStatus: null,
      })),
    );
  });

  test("replay sends delivered events again with their original webhook-id", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    const [original] = await receiver.waitFor(1);
    const seq = Number(original?.headers["resolay-event-seq"]);
    const replay = await send(
      workspace.app,
      "POST",
      `/api/v1/webhooks/${hook.id}/replay`,
      {
        as: workspace.admin,
        body: { fromSeq: seq },
      },
    );
    expect(replay.body).toEqual({ queued: 1 });
    await dispatchOnce(dispatcherFor(workspace));
    const [, again] = await receiver.waitFor(2);
    expect(again?.headers["webhook-id"]).toBe(original?.headers["webhook-id"]);
  });

  test("only admins manage webhooks", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const sent = await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: mia.credentials,
      body: { resource: "workspace", url: "https://example.com/hook" },
    });
    expect(sent.status).toBe(403);
  });
});

describe("the outbound address rule", () => {
  test("saving a private URL is refused unless RESOLAY_EGRESS_ALLOW lists it", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const strict = appFor(workspace, {
      egressAllow: parseEgressAllow(undefined),
    });
    const refused = await send(strict, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: { resource: "workspace", url: receiver.url },
    });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:egress-blocked",
    });
    const plainHttp = await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: { resource: "workspace", url: "http://example.com/hook" },
    });
    expect(plainHttp.status).toBe(422);
  });

  test("a send to a private address is blocked at send time and counts as a failed attempt", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace, parseEgressAllow(undefined)));
    expect(receiver.received).toHaveLength(0);
    const [delivery] = await deliveries(workspace, hook.id);
    expect(delivery).toMatchObject({
      state: "pending",
      attempt: 1,
      lastError: "egress-blocked",
    });
  });

  test("a hostname that resolves to a private address is blocked unless the hostname is listed", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const byName = receiver.url.replace("127.0.0.1", "localhost");
    const hook = await subscribe(workspace, receiver.url);
    await workspace.pool.query("UPDATE webhook_subscription SET url = $1", [
      byName,
    ]);
    await addUser(workspace, "mia");
    await dispatchOnce(
      dispatcherFor(workspace, parseEgressAllow("10.0.0.0/8")),
    );
    expect(receiver.received).toHaveLength(0);
    await makeDue(workspace);
    await dispatchOnce(dispatcherFor(workspace, parseEgressAllow("localhost")));
    const [delivery] = await receiver.waitFor(1);
    expect(verified(hook.secret, delivery as Received).type).toBe(
      "actor.created",
    );
  });

  test("a stored plain http URL is refused at send time once RESOLAY_EGRESS_ALLOW no longer lists its host", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const byName = receiver.url.replace("127.0.0.1", "localhost");
    const hook = await subscribe(workspace, receiver.url);
    await workspace.pool.query("UPDATE webhook_subscription SET url = $1", [
      byName,
    ]);
    await addUser(workspace, "mia");
    await dispatchOnce(
      dispatcherFor(workspace, parseEgressAllow("127.0.0.0/8,::1")),
    );
    expect(receiver.received).toHaveLength(0);
    const [delivery] = await deliveries(workspace, hook.id);
    expect(delivery).toMatchObject({
      state: "pending",
      attempt: 1,
      lastError: "egress-blocked",
    });
  });

  test.each([
    "https://0177.0.0.1/hook",
    "https://2130706433/hook",
    "https://0x7f000001/hook",
    "https://127.1/hook",
    "https://[::ffff:7f00:1]/hook",
    "https://[::7f00:1]/hook",
    "https://[64:ff9b::7f00:1]/hook",
    "https://[2002:7f00:1::1]/hook",
    "https://198.18.0.1/hook",
    "https://240.0.0.1/hook",
  ])("saving %s is refused as a private address", async (url) => {
    const workspace = await setUpWorkspace();
    const strict = appFor(workspace, {
      egressAllow: parseEgressAllow(undefined),
    });
    const refused = await send(strict, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: { resource: "workspace", url },
    });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:egress-blocked",
    });
  });
});

test("the running dispatcher wakes on NOTIFY instead of waiting for its 5-second poll", async () => {
  const workspace = await setUpWorkspace();
  const receiver = await startReceiver();
  await subscribe(workspace, receiver.url);
  using poll = holdDispatcherPoll();
  const stop = await startDispatcher(workspace.pool, dispatcherFor(workspace));
  try {
    await poll.waiting;
    const started = Date.now();
    await addUser(workspace, "mia");
    await receiver.waitFor(1, pollIntervalMs - 1000);
    expect(receiver.received).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(pollIntervalMs - 1000);
  } finally {
    await stop();
  }
}, 20_000);
