import {
  ChatIntegration,
  chatChannelsPerPerson,
  WebhookWithSecret,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  chatMaxAttempts,
  chatRetryDelaysSeconds,
  dispatchOnce,
  fanOut,
  maxAttempts,
  sendDue,
} from "../src/events/dispatcher.ts";
import { seal } from "../src/secret-box.ts";
import { type Credentials, dispatcherFor, secretKey, send } from "./client.ts";
import { databaseTime, expectRetryScheduled } from "./delivery-claims.ts";
import { addUser, setUpWorkspace, type Workspace } from "./fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { type Receiver, type Reply, startReceiver } from "./receiver.ts";
import {
  newTask,
  person,
  projectWithStatuses,
  refused,
} from "./task-fixtures.ts";

const slowDown = (seconds: number): Reply => ({
  status: 429,
  headers: { "retry-after": String(seconds) },
});

const malformedAddress = "http://%zz@127.0.0.1/hook";

async function connect(
  workspace: Workspace,
  path: string,
  as: Credentials,
  body: Record<string, unknown>,
): Promise<string> {
  const sent = await send(workspace.app, "POST", path, { as, body });
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return ChatIntegration.parse(sent.body).id;
}

async function team() {
  const workspace = await setUpWorkspace();
  const ada = await person(workspace, "ada");
  const { id: projectId } = await projectWithStatuses(
    workspace,
    ada.credentials,
    "ENG",
  );
  return {
    workspace,
    ada,
    channel: (url: string) =>
      connect(
        workspace,
        "/api/v1/projects/ENG/chat-integrations",
        ada.credentials,
        { target: "slack", url, types: ["task.created"] },
      ),
    create: (title: string) =>
      newTask(workspace, ada.credentials, { projectId, title }),
    ping: async (id: string) => {
      const path = `/api/v1/chat-integrations/${id}/ping`;
      const sent = await send(workspace.app, "POST", path, {
        as: ada.credentials,
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    },
  };
}

async function letPass(workspace: Workspace, seconds: number): Promise<void> {
  for (const table of ["chat_delivery", "chat_ping"]) {
    await workspace.pool.query(
      `UPDATE ${table} SET next_attempt_at = next_attempt_at - make_interval(secs => $1)
       WHERE state = 'pending'`,
      [seconds],
    );
  }
}

async function messagesOf(workspace: Workspace, id: string, table: string) {
  const { rows } = await workspace.pool.query(
    `SELECT state, attempt, last_status, last_error
     FROM ${table} WHERE integration_id = $1`,
    [id],
  );
  return rows;
}

async function disabledReason(workspace: Workspace, table: string) {
  const { rows } = await workspace.pool.query(
    `SELECT disabled_reason FROM ${table}`,
  );
  return rows.map((row) => row.disabled_reason);
}

function lines(receiver: Receiver): string[] {
  return receiver.received.map(
    ({ body }) =>
      /(?:Task \d+|connected)/.exec(JSON.parse(body).text)?.[0] ?? body,
  );
}

describe("a chat service that answers 429", () => {
  test("a receiver of one message a second gets all 300 messages in order, and the channel stays on", async () => {
    const { workspace, channel, create } = await team();
    let second = 0;
    let takesNextAt = 0;
    let turnedAway = 0;
    const accepted: string[] = [];
    const receiver = await startReceiver(undefined, ({ body }) => {
      if (second < takesNextAt) {
        turnedAway += 1;
        return slowDown(1);
      }
      takesNextAt = second + 1;
      accepted.push(/Task \d+/.exec(body)?.[0] ?? body);
      return { status: 200, body: "ok" };
    });
    const id = await channel(receiver.url);
    const titles = Array.from({ length: 300 }, (_, index) => `Task ${index}`);
    for (const title of titles) await create(title);

    const deps = dispatcherFor(workspace);
    for (; second < 2 * titles.length; second += 1) {
      await dispatchOnce(deps);
      if (accepted.length === titles.length) break;
      await letPass(workspace, 1);
    }
    expect(accepted).toEqual(titles);
    expect(turnedAway).toBeGreaterThan(chatMaxAttempts);
    expect(second).toBe(titles.length - 1);
    expect(await disabledReason(workspace, "chat_integration")).toEqual([null]);
    const messages = await messagesOf(workspace, id, "chat_delivery");
    expect(messages).toHaveLength(titles.length);
    for (const message of messages) {
      expect(message).toMatchObject({ state: "succeeded", attempt: 1 });
    }
  }, 120_000);

  test("one 429 holds back the later messages, a new one and the test message of that channel, and no other channel of the Team", async () => {
    const { workspace, channel, create, ping } = await team();
    const slow = await startReceiver();
    const other = await startReceiver();
    const id = await channel(slow.url);
    await channel(other.url);
    slow.respondWith([slowDown(600)]);
    await create("Task 1");
    await create("Task 2");
    const deps = dispatcherFor(workspace);
    await dispatchOnce(deps);
    await create("Task 3");
    await ping(id);
    await dispatchOnce(deps);
    await letPass(workspace, 500);
    await dispatchOnce(deps);
    expect(lines(slow)).toEqual(["Task 1"]);
    expect(lines(other)).toEqual(["Task 1", "Task 2", "Task 3"]);

    await letPass(workspace, 100);
    await dispatchOnce(deps);
    expect(
      lines(slow)
        .slice(1)
        .filter((line) => line !== "connected"),
    ).toEqual(["Task 1", "Task 2", "Task 3"]);
    expect(lines(slow)).toContain("connected");
  });

  test("a test message that gets a 429 holds back the notifications of its channel", async () => {
    const { workspace, channel, create, ping } = await team();
    const receiver = await startReceiver();
    await ping(await channel(receiver.url));
    receiver.respondWith([slowDown(600)]);
    const deps = dispatcherFor(workspace);
    await dispatchOnce(deps);
    await create("Task 1");
    await dispatchOnce(deps);
    expect(lines(receiver)).toEqual(["connected"]);
    await letPass(workspace, 600);
    await dispatchOnce(deps);
    expect(lines(receiver).toSorted()).toEqual([
      "Task 1",
      "connected",
      "connected",
    ]);
  });

  test("a message that failed before waits as well when a later one gets a 429", async () => {
    const { workspace, channel, create } = await team();
    const receiver = await startReceiver();
    await channel(receiver.url);
    receiver.respondWith([{ status: 500 }, slowDown(600)]);
    await create("Task 1");
    await create("Task 2");
    const deps = dispatcherFor(workspace);
    await dispatchOnce(deps);
    expect(lines(receiver)).toEqual(["Task 1", "Task 2"]);
    await letPass(workspace, 60);
    await dispatchOnce(deps);
    expect(receiver.received).toHaveLength(2);
    await letPass(workspace, 540);
    await dispatchOnce(deps);
    expect(lines(receiver).slice(2)).toEqual(["Task 1", "Task 2"]);
  });

  test.each([
    { told: 0, waits: 1 },
    { told: 90, waits: 90 },
    { told: 99_999_999, waits: Math.max(...chatRetryDelaysSeconds) },
  ])(
    "Retry-After $told waits $waits seconds, and more of them than a message has attempts leave the channel on",
    async ({ told, waits }) => {
      const { workspace, channel, create } = await team();
      const receiver = await startReceiver();
      const id = await channel(receiver.url);
      const answers = chatMaxAttempts + 1;
      receiver.respondWith(Array(answers).fill(slowDown(told)));
      await create("Task 1");
      const deps = dispatcherFor(workspace);
      await fanOut(deps.db);
      for (let answered = 0; answered < answers; answered += 1) {
        const before = await databaseTime(workspace);
        expect(await sendDue(deps)).toBe(1);
        const after = await databaseTime(workspace);
        await expectRetryScheduled(
          workspace,
          "chat_delivery",
          before,
          after,
          waits,
        );
        expect(await messagesOf(workspace, id, "chat_delivery")).toMatchObject([
          { state: "pending", attempt: 0, last_status: 429 },
        ]);
        await letPass(workspace, waits);
      }
      expect(await sendDue(deps)).toBe(1);
      expect(await messagesOf(workspace, id, "chat_delivery")).toMatchObject([
        { state: "succeeded", attempt: 1 },
      ]);
      expect(await disabledReason(workspace, "chat_integration")).toEqual([
        null,
      ]);
    },
  );

  test.each(["chat_delivery", "chat_ping"])(
    "a %s row that got only 429 for 24 hours ends as dead, and the channel stays on and posts the next message",
    async (table) => {
      const { workspace, channel, create, ping } = await team();
      const receiver = await startReceiver();
      const id = await channel(receiver.url);
      receiver.respondWith(Array(3).fill(slowDown(1800)));
      if (table === "chat_ping") await ping(id);
      else await create("Task 1");
      const started = Date.now();
      let hours = 0;
      const deps = {
        ...dispatcherFor(workspace),
        wallNow: () => started + hours * 60 * 60 * 1000,
      };
      for (hours of [0, 12, 23.9]) {
        await dispatchOnce(deps);
        expect(await messagesOf(workspace, id, table)).toMatchObject([
          { state: "pending", attempt: 0 },
        ]);
        await letPass(workspace, 1800);
      }
      expect(receiver.received).toHaveLength(3);

      hours = 24;
      await dispatchOnce(deps);
      expect(receiver.received).toHaveLength(3);
      expect(await messagesOf(workspace, id, table)).toMatchObject([
        {
          state: "dead",
          attempt: 0,
          last_error: `rate-limited since ${new Date(started).toISOString()}`,
        },
      ]);
      expect(await disabledReason(workspace, "chat_integration")).toEqual([
        null,
      ]);
      await create("Task 2");
      await dispatchOnce(deps);
      expect(lines(receiver).slice(3)).toEqual(["Task 2"]);
    },
  );

  test("two workers send a channel its messages one at a time and in order, whichever of them claims first", async () => {
    const { workspace, channel, create } = await team();
    const receiver = await startReceiver();
    await channel(receiver.url);
    await create("Task 1");
    await create("Task 2");
    const workers = [dispatcherFor(workspace), dispatcherFor(workspace)];
    await fanOut(dispatcherFor(workspace).db);
    for (const [first, second] of [workers, workers.toReversed()]) {
      if (!first || !second) throw new Error("Two workers");
      const answer = Promise.withResolvers<void>();
      receiver.respondWith([
        { ...slowDown(600), beforeReplying: () => answer.promise },
      ]);
      const before = receiver.received.length;
      const sending = sendDue(first);
      settledBeforeTeardown(sending);
      try {
        await receiver.waitFor(before + 1);
        expect(await sendDue(second)).toBe(0);
      } finally {
        answer.resolve();
      }
      expect(await sending).toBe(1);
      expect(await sendDue(second)).toBe(0);
      await letPass(workspace, 600);
    }
    const answer = Promise.withResolvers<void>();
    receiver.respondWith([
      { status: 204, beforeReplying: () => answer.promise },
    ]);
    const together = workers.map((worker) => sendDue(worker));
    for (const sending of together) settledBeforeTeardown(sending);
    try {
      await receiver.waitFor(3);
      expect(await Promise.race(together)).toBe(0);
    } finally {
      answer.resolve();
    }
    expect((await Promise.all(together)).toSorted()).toEqual([0, 1]);
    for (const worker of workers) await sendDue(worker);
    expect(lines(receiver)).toEqual(["Task 1", "Task 1", "Task 1", "Task 2"]);
  });

  test.each(["chat_delivery", "chat_ping"])(
    "saving a new address ends the wait of a %s row",
    async (table) => {
      const { workspace, ada, channel, create, ping } = await team();
      const before = await startReceiver();
      const after = await startReceiver();
      const id = await channel(before.url);
      before.respondWith([slowDown(1800)]);
      if (table === "chat_ping") await ping(id);
      else await create("Task 1");
      const deps = dispatcherFor(workspace);
      await dispatchOnce(deps);
      expect(before.received).toHaveLength(1);
      const moved = await send(
        workspace.app,
        "PATCH",
        `/api/v1/chat-integrations/${id}`,
        { as: ada.credentials, body: { url: after.url } },
      );
      expect(moved.status).toBe(200);
      await dispatchOnce(deps);
      expect(before.received).toHaveLength(1);
      expect(lines(after)).toEqual([
        table === "chat_ping" ? "connected" : "Task 1",
      ]);
    },
  );
});

describe("the number of personal chat channels", () => {
  const mine = "/api/v1/me/chat-integrations";
  const body = {
    target: "slack",
    url: "http://127.0.0.1:1/hook",
    mentions: false,
  };

  async function withChannels(count: number) {
    const set = await team();
    for (let index = 0; index < count; index += 1) {
      await connect(set.workspace, mine, set.ada.credentials, body);
    }
    const add = () =>
      send(set.workspace.app, "POST", mine, { as: set.ada.credentials, body });
    const total = async () => {
      const { rows } = await set.workspace.pool.query(
        "SELECT count(*)::int AS total FROM chat_integration WHERE user_id = $1",
        [set.ada.id],
      );
      return rows[0].total;
    };
    return { ...set, add, total };
  }

  test("a person connects 20 and the next is refused, while Team channels and other people are not limited by them", async () => {
    const { workspace, channel, add, total } = await withChannels(
      chatChannelsPerPerson,
    );
    expect(refused(await add(), "too-many-chat-channels").title).toBe(
      "A person has at most 20 chat channels of their own",
    );
    expect(await total()).toBe(20);
    for (let index = 0; index <= chatChannelsPerPerson; index += 1) {
      await channel(body.url);
    }
    const mia = await person(workspace, "mia");
    await connect(workspace, mine, mia.credentials, body);
  });

  test("a person who has more keeps them and adds one again below 20", async () => {
    const { workspace, ada, add, total } = await withChannels(1);
    await workspace.pool.query(
      `INSERT INTO chat_integration (target, url, url_hint, user_id, mentions, created_by_id, fanout_seq)
       SELECT target, url, url_hint, user_id, mentions, created_by_id, fanout_seq
       FROM chat_integration, generate_series(1, 20)`,
    );
    refused(await add(), "too-many-chat-channels");
    expect(await total()).toBe(21);
    const { rows } = await workspace.pool.query(
      "SELECT id FROM chat_integration LIMIT 2",
    );
    for (const { id } of rows) {
      refused(await add(), "too-many-chat-channels");
      const path = `/api/v1/chat-integrations/${id}`;
      const sent = await send(workspace.app, "DELETE", path, {
        as: ada.credentials,
      });
      expect(sent.status).toBe(204);
    }
    expect((await add()).status).toBe(201);
    expect(await total()).toBe(20);
  });

  test("of two requests at the same time for the last place one is refused", async () => {
    const { workspace, ada, add, total } = await withChannels(
      chatChannelsPerPerson - 1,
    );
    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT actor_id FROM app_user WHERE actor_id = $1 FOR UPDATE",
      [ada.id],
    );
    const adding = [add(), add()];
    for (const request of adding) settledBeforeTeardown(request);
    await untilWaitingOnALock(workspace, { waiters: adding, atLeast: 2 });
    await holder.end("COMMIT");
    const statuses = (await Promise.all(adding)).map(({ status }) => status);
    expect(statuses.toSorted()).toEqual([201, 422]);
    expect(await total()).toBe(chatChannelsPerPerson);
  });
});

describe("an address with a malformed user name", () => {
  test("is refused when a webhook or a chat channel is saved", async () => {
    const { workspace, ada, channel } = await team();
    const receiver = await startReceiver();
    const id = await channel(receiver.url);
    const hook = await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: { url: receiver.url, filter: { types: [] } },
    });
    const hookPath = `/api/v1/webhooks/${WebhookWithSecret.parse(hook.body).id}`;
    const url = malformedAddress;
    for (const [method, path, as, body] of [
      ["POST", "/api/v1/webhooks", workspace.admin, { filter: { types: [] } }],
      ["PATCH", hookPath, workspace.admin, {}],
      [
        "POST",
        "/api/v1/me/chat-integrations",
        ada.credentials,
        { target: "slack", mentions: false },
      ],
      [
        "POST",
        "/api/v1/projects/ENG/chat-integrations",
        ada.credentials,
        { target: "slack" },
      ],
      ["PATCH", `/api/v1/chat-integrations/${id}`, ada.credentials, {}],
    ] as const) {
      const sent = await send(workspace.app, method, path, {
        as,
        body: { ...body, url },
      });
      refused(sent, "egress-blocked");
    }
  });

  test("counts as a failed attempt of a stored webhook, which is disabled as failing after the last one", async () => {
    const workspace = await setUpWorkspace();
    const hook = await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: { url: "http://127.0.0.1/hook", filter: { types: [] } },
    });
    expect(hook.status).toBe(201);
    await workspace.pool.query("UPDATE webhook_subscription SET url = $1", [
      malformedAddress,
    ]);
    await addUser(workspace, "mia");
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    await workspace.pool.query(
      "DELETE FROM webhook_delivery WHERE event_seq > (SELECT min(event_seq) FROM webhook_delivery)",
    );
    const read = async () =>
      (
        await workspace.pool.query(
          "SELECT state, attempt, last_error FROM webhook_delivery",
        )
      ).rows;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      expect(await sendDue(deps)).toBe(1);
      expect(await read()).toEqual([
        {
          state: attempt < maxAttempts ? "pending" : "dead",
          attempt,
          last_error: "URI malformed",
        },
      ]);
      await workspace.pool.query(
        "UPDATE webhook_delivery SET next_attempt_at = now()",
      );
    }
    expect(await disabledReason(workspace, "webhook_subscription")).toEqual([
      "failing",
    ]);
  });

  test("counts as a failed attempt of a stored chat channel, which is disabled as failing after the last one", async () => {
    const { workspace, channel, create } = await team();
    const id = await channel("http://127.0.0.1/hook");
    await workspace.pool.query("UPDATE chat_integration SET url = $1", [
      seal(secretKey, malformedAddress),
    ]);
    await create("Task 1");
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    for (let attempt = 1; attempt <= chatMaxAttempts; attempt += 1) {
      expect(await sendDue(deps)).toBe(1);
      expect(await messagesOf(workspace, id, "chat_delivery")).toMatchObject([
        { attempt, last_error: "URI malformed" },
      ]);
      await letPass(workspace, 3600);
    }
    expect(await disabledReason(workspace, "chat_integration")).toEqual([
      "failing",
    ]);
  });
});
