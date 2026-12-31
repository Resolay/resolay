import {
  type Notification,
  type NotificationCategory,
  NotificationId,
  type PushChannel,
  PushPayload,
  type UpdateNotificationSettings,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  chatRetryDelaysSeconds,
  type DispatcherDependencies,
  dispatchOnce,
  fanOut,
  pruneExpired,
  sendDue,
} from "../src/events/dispatcher.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import {
  type NewNotification,
  queuePushDeliveries,
} from "../src/push/fan-out.ts";
import { pushPayloadJson } from "../src/push/send.ts";
import { newVapidKeys } from "../src/push/vapid.ts";
import { parseSecretKey, type SecretKey, seal } from "../src/secret-box.ts";
import { storeAsAdminNotOwner } from "./admin-not-owner.ts";
import { dispatcherFor, publicUrl, secretKey } from "./client.ts";
import {
  expectExpiredClaimIgnored,
  expectLeaseExpiresWhileBlocked,
  expectLostClaimBeforeSend,
  expectLostClaimDuringSend,
  expectReceiverLockedFirst,
  expectRefusedSendsExhaustRetries,
  expectStalledWorkerLeavesLaterDeliveryIntact,
} from "./delivery-claims.ts";
import { stubLookup } from "./dns.ts";
import { createProject, joinAsOwner, setMember } from "./fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { verifiedVapidClaims } from "./push-browser.ts";
import {
  type Device,
  deviceOf,
  instanceKey,
  type Person,
  type PushWorkspace,
  pushPerson,
  pushWorkspace,
  rowCount,
  signIn,
  subscribe,
  subscriptionsOf,
} from "./push-fixtures.ts";
import type { Received } from "./receiver.ts";
import {
  act,
  commentOn,
  inboxOf,
  newTask,
  oneNotificationPerCategory,
  patchTask,
  projectWithStatuses,
  type TestProject,
  textChanges,
  writeText,
  written,
} from "./task-fixtures.ts";

type PushTeam = {
  workspace: PushWorkspace;
  project: TestProject;
  ada: Person;
  bob: Person;
  laptop: Device;
  deps: DispatcherDependencies;
};

async function pushTeam(): Promise<PushTeam> {
  const workspace = await pushWorkspace();
  const ada = await pushPerson(workspace, "ada");
  const bob = await pushPerson(workspace, "bob");
  const project = await projectWithStatuses(workspace, ada.credentials, "ENG");
  await joinAsOwner(workspace, "ENG");
  await setMember(workspace, "ENG", bob.id);
  const laptop = deviceOf(workspace.pushService, "laptop");
  await subscribe(workspace, bob.credentials, laptop);
  return {
    workspace,
    project,
    ada,
    bob,
    laptop,
    deps: dispatcherFor(workspace),
  };
}

function assignToBob(
  { workspace, project, ada, bob }: PushTeam,
  title = "Export",
) {
  return newTask(workspace, ada.credentials, {
    projectId: project.id,
    title,
    assigneeId: bob.id,
  });
}

function pushesTo(workspace: PushWorkspace, device: Device): Received[] {
  const { pathname } = new URL(device.endpoint);
  return workspace.pushService.received.filter(({ path }) => path === pathname);
}

function payloadOf(received: Received, device: Device): PushPayload {
  return PushPayload.parse(
    JSON.parse(device.browser.decrypt(received.bytes).toString("utf8")),
  );
}

function payloadsTo(workspace: PushWorkspace, device: Device): PushPayload[] {
  return pushesTo(workspace, device).map((received) =>
    payloadOf(received, device),
  );
}

async function deliveryRows(workspace: PushWorkspace) {
  const { rows } = await workspace.pool.query<{
    state: string;
    attempt: number;
    lastStatus: number | null;
    lastError: string | null;
    waitSeconds: number;
  }>(
    `SELECT state, attempt, last_status AS "lastStatus", last_error AS "lastError",
       extract(epoch FROM next_attempt_at - now())::float AS "waitSeconds"
     FROM push_delivery`,
  );
  return rows;
}

async function makePushesDue(workspace: PushWorkspace): Promise<void> {
  await workspace.pool.query(
    "UPDATE push_delivery SET next_attempt_at = now() WHERE state = 'pending'",
  );
}

describe("the push service's answer", () => {
  async function onePush(table: "push_delivery" | "push_test") {
    const team = await pushTeam();
    if (table === "push_delivery") {
      await assignToBob(team);
    } else {
      await act(
        team.workspace,
        team.bob.credentials,
        "POST",
        "/api/v1/me/push-subscriptions/test",
      );
    }
    return team;
  }

  test.each(["push_delivery", "push_test"] as const)(
    "a 410 locks the receiver then %s and ignores a lease that expired while blocked",
    async (table) => {
      const { workspace, bob } = await onePush(table);
      await expectLeaseExpiresWhileBlocked(
        workspace,
        table,
        workspace.pushService,
        410,
      );
      expect(await subscriptionsOf(workspace, bob.credentials)).toHaveLength(1);
    },
  );

  test.each(["push_delivery", "push_test"] as const)(
    "gone replies lock the subscription before %s so deletion can cascade",
    async (table) => {
      const team = await onePush(table);
      if (table === "push_delivery") await assignToBob(team, "Second");
      await expectReceiverLockedFirst(
        team.workspace,
        table,
        team.workspace.pushService,
        table === "push_delivery" ? 2 : 1,
      );
    },
  );

  test.each(["push_delivery", "push_test"] as const)(
    "an expired matching %s lease cannot record a reply or delete the subscription",
    async (table) => {
      const { workspace, bob } = await onePush(table);
      await expectExpiredClaimIgnored(
        workspace,
        table,
        workspace.pushService,
        410,
      );
      expect(await subscriptionsOf(workspace, bob.credentials)).toHaveLength(1);
    },
  );

  test("an expired matching push lease cannot record a drop without renewal", async () => {
    const { workspace } = await onePush("push_delivery");
    await expectExpiredClaimIgnored(
      workspace,
      "push_delivery",
      workspace.pushService,
      "drop",
    );
  });

  test.each(["push_delivery", "push_test"] as const)(
    "%s does not send after losing its claim before the request",
    async (table) => {
      const { workspace } = await onePush(table);
      await expectLostClaimBeforeSend(workspace, table, workspace.pushService);
    },
  );

  test.each(["push_delivery", "push_test"] as const)(
    "a stalled %s worker writes no request and preserves the later claim's success",
    async (table) => {
      const { workspace } = await onePush(table);
      await expectStalledWorkerLeavesLaterDeliveryIntact(
        workspace,
        table,
        workspace.pushService,
      );
    },
  );

  test.each(["push_delivery", "push_test"] as const)(
    "%s send budget refusals use retry backoff and reach the attempt limit",
    async (table) => {
      const { workspace, bob } = await onePush(table);
      await expectRefusedSendsExhaustRetries(
        workspace,
        table,
        workspace.pushService,
        chatRetryDelaysSeconds,
      );
      expect(await subscriptionsOf(workspace, bob.credentials)).toHaveLength(1);
    },
  );

  test.each(["push_delivery", "push_test"] as const)(
    "a stale %s reply cannot change the new claim or delete its subscription",
    async (table) => {
      const { workspace, bob } = await onePush(table);
      await expectLostClaimDuringSend(
        workspace,
        table,
        workspace.pushService,
        410,
      );
      expect(await subscriptionsOf(workspace, bob.credentials)).toHaveLength(1);
    },
  );

  test("201 delivers the push, encrypted for the browser and signed with the instance's VAPID key for the push service's origin", async () => {
    const team = await pushTeam();
    const { workspace, laptop, deps } = team;
    workspace.pushService.respondWith([{ status: 201 }]);
    await assignToBob(team);
    await dispatchOnce(deps);
    const [received, ...more] = pushesTo(workspace, laptop);
    expect(more).toEqual([]);
    if (!received) throw new Error("No push arrived");
    expect(received.headers).toMatchObject({
      ttl: "86400",
      urgency: "high",
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
    });
    const { publicKey, claims } = verifiedVapidClaims(
      received.headers.authorization ?? "",
    );
    expect(publicKey).toBe(await instanceKey(workspace));
    expect(claims.aud).toBe(new URL(laptop.endpoint).origin);
    expect(claims.sub).toBe(publicUrl.href);
    expect(payloadOf(received, laptop).title).toBe("ENG-1 Export");
    expect(await deliveryRows(workspace)).toMatchObject([
      { state: "succeeded", attempt: 1, lastStatus: 201, lastError: null },
    ]);
  });

  test.each([404, 410])("%s deletes the subscription", async (status) => {
    const team = await pushTeam();
    const { workspace, bob, deps } = team;
    workspace.pushService.respondWith([{ status }]);
    await assignToBob(team);
    await dispatchOnce(deps);
    expect(workspace.pushService.received).toHaveLength(1);
    expect(await subscriptionsOf(workspace, bob.credentials)).toEqual([]);
    expect(await deliveryRows(workspace)).toEqual([]);
  });

  test.each([
    [
      "https to a private address",
      (url: string) => url.replace("http:", "https:"),
    ],
    [
      "plain http to a public address",
      (url: string) => url.replace("127.0.0.1", "203.0.113.7"),
    ],
    [
      "https to a name that resolves to 0.0.0.0",
      (url: string) =>
        url.replace("http://127.0.0.1", "https://push.example.test"),
    ],
  ])(
    "a stored endpoint over %s gets no request, fails the attempt and keeps its subscription, also when RESOLAY_EGRESS_ALLOW lists its host",
    async (_, endpointOf) => {
      const team = await pushTeam();
      const { workspace, bob, deps } = team;
      const endpoint = endpointOf(team.laptop.endpoint);
      stubLookup("push.example.test", () => [
        { address: "0.0.0.0", family: 4 },
      ]);
      await workspace.pool.query("UPDATE push_subscription SET endpoint = $1", [
        seal(secretKey, endpoint),
      ]);
      await assignToBob(team);
      await dispatchOnce({
        ...deps,
        egressAllow: parseEgressAllow(
          "127.0.0.1,203.0.113.7,push.example.test",
        ),
        pushEgressAllow: parseEgressAllow(undefined),
      });
      expect(workspace.pushService.requestsStarted).toBe(0);
      expect(await subscriptionsOf(workspace, bob.credentials)).toHaveLength(1);
      expect(await deliveryRows(workspace)).toMatchObject([
        { state: "pending", attempt: 1, lastError: "egress-blocked" },
      ]);
    },
  );

  test("413 is dead at once with its status, is never retried, and keeps the subscription", async () => {
    const team = await pushTeam();
    const { workspace, bob, deps } = team;
    workspace.pushService.respondWith([{ status: 413 }]);
    await assignToBob(team);
    await dispatchOnce(deps);
    await makePushesDue(workspace);
    await dispatchOnce(deps);
    expect(workspace.pushService.received).toHaveLength(1);
    expect(await deliveryRows(workspace)).toMatchObject([
      { state: "dead", attempt: 1, lastStatus: 413 },
    ]);
    expect(await subscriptionsOf(workspace, bob.credentials)).toHaveLength(1);
  });

  test("429 waits at least the Retry-After seconds before the next attempt", async () => {
    const team = await pushTeam();
    const { workspace, deps } = team;
    workspace.pushService.respondWith([
      { status: 429, headers: { "retry-after": "120" } },
    ]);
    await assignToBob(team);
    await dispatchOnce(deps);
    const [row] = await deliveryRows(workspace);
    expect(row).toMatchObject({
      state: "pending",
      attempt: 1,
      lastStatus: 429,
    });
    expect(row?.waitSeconds).toBeGreaterThan(119);
    await dispatchOnce(deps);
    expect(workspace.pushService.received).toHaveLength(1);
  });

  test("500 is retried on the chat schedule, then dead, and the subscription is kept", async () => {
    const team = await pushTeam();
    const { workspace, bob, deps } = team;
    workspace.pushService.respondWith(
      Array.from({ length: chatRetryDelaysSeconds.length + 1 }, () => ({
        status: 500,
      })),
    );
    await assignToBob(team);
    const waits: number[] = [];
    await dispatchOnce(deps);
    for (const _ of chatRetryDelaysSeconds) {
      const [row] = await deliveryRows(workspace);
      waits.push(Math.round(row?.waitSeconds ?? 0));
      await makePushesDue(workspace);
      await dispatchOnce(deps);
    }
    expect(waits).toEqual([...chatRetryDelaysSeconds]);
    expect(workspace.pushService.received).toHaveLength(
      chatRetryDelaysSeconds.length + 1,
    );
    expect(await deliveryRows(workspace)).toMatchObject([
      {
        state: "dead",
        attempt: chatRetryDelaysSeconds.length + 1,
        lastStatus: 500,
      },
    ]);
    expect(await subscriptionsOf(workspace, bob.credentials)).toHaveLength(1);
  });
});

describe("a send re-reads the notification", () => {
  const changes: [
    string,
    (team: PushTeam, notification: Notification) => Promise<void>,
    string,
  ][] = [
    [
      "read",
      ({ workspace, bob }, notification) =>
        act(
          workspace,
          bob.credentials,
          "PATCH",
          `/api/v1/notifications/${notification.id}`,
          { read: true },
        ),
      "notification-read",
    ],
    [
      "archived",
      ({ workspace, bob }, notification) =>
        act(
          workspace,
          bob.credentials,
          "POST",
          `/api/v1/notifications/${notification.id}/archive`,
        ),
      "notification-archived",
    ],
    [
      "on a task the person can no longer read",
      async ({ workspace }) => {
        const ops = await createProject(workspace, workspace.admin, "OPS");
        written(
          await patchTask(workspace, workspace.admin, "ENG-1", {
            projectId: ops.id,
          }),
        );
      },
      "task-not-visible",
    ],
    [
      "of a workspace admin who is not an owner and has left the team",
      async ({ workspace, bob }) => {
        await storeAsAdminNotOwner(workspace, bob.id);
        await act(
          workspace,
          workspace.admin,
          "DELETE",
          `/api/v1/teams/ENG/members/${bob.id}`,
        );
      },
      "task-not-visible",
    ],
  ];

  test.each(changes)(
    "a notification %s after fan-out sends no push",
    async (_, change, reason) => {
      const team = await pushTeam();
      const { workspace, bob, deps } = team;
      await assignToBob(team);
      await fanOut(deps.db);
      const [notification] = await inboxOf(workspace, bob.credentials);
      if (!notification) throw new Error("No notification");
      await change(team, notification);
      await sendDue(deps);
      expect(workspace.pushService.received).toEqual([]);
      expect(await deliveryRows(workspace)).toMatchObject([
        { state: "dead", lastError: reason },
      ]);
    },
  );

  test.each(textChanges)(
    "a push that failed before %s goes out with the text of now",
    async (_, on, changed) => {
      const { workspace, project, ada, bob, laptop, deps } = await pushTeam();
      const line = {
        assigneeId: "ada assigned ENG-1 Export to you",
        delegateId: "ada delegated ENG-1 Export to you",
        comment: "ada commented on ENG-1 Export",
      }[on];
      const task = await newTask(workspace, bob.credentials, {
        projectId: project.id,
        title: "Export",
      });
      const changeText = await writeText(
        workspace,
        ada.credentials,
        task,
        bob.id,
        on,
        "At first this",
      );
      workspace.pushService.respondWith([{ status: 500 }]);
      await dispatchOnce(deps);
      await changeText(changed);
      await makePushesDue(workspace);
      await sendDue(deps);
      expect(payloadsTo(workspace, laptop).map(({ body }) => body)).toEqual([
        `${line}\nAt first this`,
        changed === null ? line : `${line}\n${changed}`,
      ]);
    },
  );

  test("a notification whose recipient was deactivated after fan-out sends no push", async () => {
    const team = await pushTeam();
    const { workspace, bob, deps } = team;
    await assignToBob(team);
    await fanOut(deps.db);
    await act(workspace, workspace.admin, "PATCH", `/api/v1/users/${bob.id}`, {
      deactivated: true,
    });
    await dispatchOnce(deps);
    expect(workspace.pushService.received).toEqual([]);
  });
});

describe("after the dispatcher was stopped", () => {
  async function ageEverything(workspace: PushWorkspace): Promise<void> {
    const twoDays = "interval '2 days'";
    await workspace.pool.query(
      `UPDATE event SET occurred_at = occurred_at - ${twoDays}`,
    );
    await workspace.pool.query(
      `UPDATE notification SET created_at = created_at - ${twoDays}`,
    );
    await workspace.pool.query(
      `UPDATE push_delivery SET next_attempt_at = next_attempt_at - ${twoDays}`,
    );
  }

  async function notificationAgeSeconds(
    workspace: PushWorkspace,
  ): Promise<number> {
    const { rows } = await workspace.pool.query<{ age: number }>(
      `SELECT extract(epoch FROM now() - created_at)::float AS age FROM notification`,
    );
    const [only, ...more] = rows;
    if (!only || more.length > 0) throw new Error("Expected one notification");
    return only.age;
  }

  test.each([
    ["before", false],
    ["after", true],
  ])(
    "an unread notification older than the push TTL is still pushed, once, when the dispatcher resumes from an outage that began %s its fan-out",
    async (_, fannedOutBeforeOutage) => {
      const team = await pushTeam();
      const { workspace, bob, laptop, deps } = team;
      workspace.pushService.respondWith([{ status: 201 }]);
      await assignToBob(team);
      if (fannedOutBeforeOutage) await fanOut(deps.db);
      await ageEverything(workspace);
      await dispatchOnce(deps);
      const [notification, ...more] = await inboxOf(workspace, bob.credentials);
      expect(more).toEqual([]);
      const [received, ...again] = pushesTo(workspace, laptop);
      expect(again).toEqual([]);
      if (!received) throw new Error("No push arrived");
      expect(payloadOf(received, laptop).notificationId).toBe(notification?.id);
      expect(await notificationAgeSeconds(workspace)).toBeGreaterThan(
        Number(received.headers.ttl),
      );
      expect(await deliveryRows(workspace)).toMatchObject([
        { state: "succeeded", attempt: 1, lastStatus: 201 },
      ]);
    },
  );

  test("a delivered push is never sent again: another dispatcher pass, a replayed fan-out, and queueing the same notification again send nothing more", async () => {
    const team = await pushTeam();
    const { workspace, laptop, deps } = team;
    workspace.pushService.respondWith([{ status: 201 }]);
    await assignToBob(team);
    await dispatchOnce(deps);
    expect(pushesTo(workspace, laptop)).toHaveLength(1);
    const makeEveryPushDue = () =>
      workspace.pool.query("UPDATE push_delivery SET next_attempt_at = now()");

    await makeEveryPushDue();
    await dispatchOnce(deps);

    await workspace.pool.query("UPDATE notification_fanout SET fanout_seq = 0");
    await makeEveryPushDue();
    await dispatchOnce(deps);

    const { rows: notifications } = await workspace.pool.query<NewNotification>(
      `SELECT id, user_id AS "userId", type, event_seq::int AS "eventSeq" FROM notification`,
    );
    expect(notifications).toHaveLength(1);
    await deps.db.transaction((tx) => queuePushDeliveries(tx, notifications));
    await makeEveryPushDue();
    await dispatchOnce(deps);

    expect(pushesTo(workspace, laptop)).toHaveLength(1);
    expect(await deliveryRows(workspace)).toMatchObject([
      { state: "succeeded", attempt: 1, lastStatus: 201 },
    ]);
  });
});

describe("the push payload", () => {
  test("carries the notification ID, the task identifier and title, the notification line with the comment, the task URL, and the task ID as tag", async () => {
    const team = await pushTeam();
    const { workspace, ada, bob, project, laptop, deps } = team;
    const exported = await newTask(workspace, bob.credentials, {
      projectId: project.id,
      title: "Export",
    });
    await commentOn(workspace, ada.credentials, exported.id, "Looks good");
    await dispatchOnce(deps);
    const [notification] = await inboxOf(workspace, bob.credentials);
    expect(payloadsTo(workspace, laptop)).toEqual([
      {
        notificationId: notification?.id,
        title: "ENG-1 Export",
        body: "ada commented on ENG-1 Export\nLooks good",
        url: "https://resolay.test/tasks/ENG-1",
        tag: exported.id,
      },
    ]);
  });

  test("shows the text of a comment on one line, without Markdown marks", async () => {
    const team = await pushTeam();
    const { workspace, ada, bob, project, laptop, deps } = team;
    const exported = await newTask(workspace, bob.credentials, {
      projectId: project.id,
      title: "Export",
    });
    for (const body of [
      "**Done**, see [the\nnotes](https://a.example)\n\n- `one`\n- two",
      "<!-- hidden -->",
      `One\n\n[Notes](https://a.example/${"b".repeat(1800)})`,
    ]) {
      await commentOn(workspace, ada.credentials, exported.id, body);
      await dispatchOnce(deps);
    }
    const line = "ada commented on ENG-1 Export";
    expect(payloadsTo(workspace, laptop).map(({ body }) => body)).toEqual([
      `${line}\nDone, see the notes one two`,
      line,
      `${line}\nOne Notes`,
    ]);
  });

  test("a long comment cuts the body by code points, ending with …, so the payload stays within 3,000 bytes", async () => {
    const team = await pushTeam();
    const { workspace, ada, bob, project, laptop, deps } = team;
    const title = `Export ${"é".repeat(400)}`;
    const exported = await newTask(workspace, bob.credentials, {
      projectId: project.id,
      title,
    });
    await commentOn(workspace, ada.credentials, exported.id, "😀".repeat(600));
    await dispatchOnce(deps);
    const [received] = pushesTo(workspace, laptop);
    if (!received) throw new Error("No push arrived");
    const plaintext = laptop.browser.decrypt(received.bytes);
    expect(plaintext.length).toBeLessThanOrEqual(3000);
    expect(plaintext.length).toBeGreaterThan(2990);
    const { title: shownTitle, body } = payloadOf(received, laptop);
    expect(shownTitle).toBe(`ENG-1 ${title}`);
    expect(body.endsWith("…")).toBe(true);
    expect(body.isWellFormed()).toBe(true);
    expect(
      `ada commented on ENG-1 ${title}\n${"😀".repeat(499)}`.startsWith(
        body.slice(0, -1),
      ),
    ).toBe(true);
  });

  const payloadLimit = 3000;
  const fixedFields = {
    notificationId: NotificationId.parse(
      "01930000-0000-7000-8000-000000000001",
    ),
    url: "https://resolay.example.test/tasks/ENG-1",
    tag: "01930000-0000-7000-8000-000000000002",
  };
  const payloadWith = (title: string, body: string): PushPayload => ({
    ...fixedFields,
    title,
    body,
  });
  const fillTo = (bytes: number, other: string) =>
    "a".repeat(
      bytes - Buffer.byteLength(JSON.stringify(payloadWith(other, ""))),
    );
  const cutPayload = (json: string): PushPayload => {
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(payloadLimit);
    expect(Buffer.from(json).toString()).toBe(json);
    const payload = PushPayload.parse(JSON.parse(json));
    expect(payload).toMatchObject(fixedFields);
    expect(payload.title.isWellFormed()).toBe(true);
    expect(payload.body.isWellFormed()).toBe(true);
    return payload;
  };
  const isCutFrom = (cut: string, whole: string) =>
    cut.endsWith("…") && whole.startsWith(cut.slice(0, -1));

  test.each([
    ["body", payloadWith("ENG-1 Export", fillTo(payloadLimit, "ENG-1 Export"))],
    ["title", payloadWith(fillTo(payloadLimit, ""), "")],
  ])(
    "a payload of exactly 3,000 bytes with a long %s is sent unchanged",
    (_, payload) => {
      expect(Buffer.byteLength(JSON.stringify(payload))).toBe(payloadLimit);
      expect(pushPayloadJson(payload)).toBe(JSON.stringify(payload));
    },
  );

  test("a payload one byte over 3,000 with a long title cuts the title, ending with …", () => {
    const title = `ENG-1 ${fillTo(payloadLimit + 1, "ENG-1 ")}`;
    const payload = cutPayload(pushPayloadJson(payloadWith(title, "")));
    expect(isCutFrom(payload.title, title)).toBe(true);
    expect(payload.body).toBe("");
  });

  test.each([
    ["Japanese", "日本語のタスク名"],
    ["emoji with surrogate pairs", "😀🎉"],
    ["a ZWJ sequence", "👩‍💻"],
    ["quotes", '"'],
    ["backslashes", "\\"],
    ["control characters", "\u0001\u001f\n"],
  ])(
    "a title of %s cuts on a code point within 3,000 bytes, ending with …, as valid JSON with valid strings",
    (_, unit) => {
      const title = `ENG-1 ${unit.repeat(3000)}`;
      const body = `ada commented on ${title}\n${unit.repeat(3000)}`;
      const payload = cutPayload(pushPayloadJson(payloadWith(title, body)));
      expect(isCutFrom(payload.title, title)).toBe(true);
      expect(isCutFrom(payload.body, body)).toBe(true);
    },
  );
});

const titleOfCategory: Record<NotificationCategory, string> = {
  assignments: "ENG-1 Alpha",
  mentions: "ENG-2 Beta",
  commentsAndReplies: "ENG-3 Gamma",
  statusChanges: "ENG-4 Delta",
  pullRequests: "ENG-5 Epsilon",
};
const categories = Object.keys(titleOfCategory) as NotificationCategory[];

async function pushesPerChannel(change: UpdateNotificationSettings): Promise<{
  pushed: Record<PushChannel, string[]>;
  inbox: string[];
}> {
  const team = await pushTeam();
  const { workspace, bob, laptop, deps } = team;
  const phone = deviceOf(workspace.pushService, "phone");
  await subscribe(workspace, await signIn(workspace, bob), phone, "mobile");
  await act(
    workspace,
    bob.credentials,
    "PATCH",
    "/api/v1/me/notification-settings",
    change,
  );
  await oneNotificationPerCategory(team);
  await dispatchOnce(deps);
  const titles = (device: Device) =>
    payloadsTo(workspace, device)
      .map(({ title }) => title)
      .sort();
  return {
    pushed: { desktop: titles(laptop), mobile: titles(phone) },
    inbox: (await inboxOf(workspace, bob.credentials))
      .map(({ task }) => `${task.identifier} ${task.title}`)
      .sort(),
  };
}

const everyTitle = Object.values(titleOfCategory).sort();
const pushChannels: PushChannel[] = ["desktop", "mobile"];

describe("the desktop and mobile columns of the preference grid", () => {
  test.each(
    pushChannels.flatMap((channel) =>
      categories.map((category) => [channel, category] as const),
    ),
  )(
    "turning off %s for %s alone stops exactly that channel's push for that category, and the Inbox still gets it",
    async (channel, category) => {
      const { pushed, inbox } = await pushesPerChannel({
        notificationCategoryPreferences: { [category]: { [channel]: false } },
      });
      for (const each of pushChannels) {
        expect(pushed[each]).toEqual(
          each === channel
            ? everyTitle.filter((title) => title !== titleOfCategory[category])
            : everyTitle,
        );
      }
      expect(inbox).toEqual(everyTitle);
    },
  );

  test.each(pushChannels)(
    "turning off the %s switch stops that channel's push for every category, and the Inbox still gets every notification",
    async (channel) => {
      const { pushed, inbox } = await pushesPerChannel({
        notificationChannelPreferences: { [channel]: false },
      });
      for (const each of pushChannels) {
        expect(pushed[each]).toEqual(each === channel ? [] : everyTitle);
      }
      expect(inbox).toEqual(everyTitle);
    },
  );
});

describe("the test push", () => {
  test("carries the fixed text to each of the person's subscriptions", async () => {
    const team = await pushTeam();
    const { workspace, bob, laptop, deps } = team;
    const phoneSession = await signIn(workspace, bob);
    const phone = deviceOf(workspace.pushService, "phone");
    await subscribe(workspace, phoneSession, phone, "mobile");
    await act(
      workspace,
      phoneSession,
      "POST",
      "/api/v1/me/push-subscriptions/test",
    );
    await dispatchOnce(deps);
    const fixed = {
      notificationId: null,
      title: "Resolay",
      body: "Push notifications are on for this device.",
      url: "https://resolay.test/settings/account/notifications",
      tag: "push-test",
    };
    expect(payloadsTo(workspace, laptop)).toEqual([fixed]);
    expect(payloadsTo(workspace, phone)).toEqual([fixed]);
  });
});

describe("push off", () => {
  test("while the stored VAPID key does not open with RESOLAY_SECRET_KEY, nothing is pushed and the deliveries wait", async () => {
    const team = await pushTeam();
    const { workspace, deps } = team;
    const otherSecretKey = parseSecretKey(
      Buffer.alloc(32, 9).toString("base64"),
    ) as SecretKey;
    const foreign = newVapidKeys(otherSecretKey);
    await workspace.pool.query(
      "UPDATE push_vapid SET public_key = $1, private_key = $2",
      [foreign.publicKey, foreign.privateKey],
    );
    await assignToBob(team);
    await act(
      workspace,
      team.bob.credentials,
      "POST",
      "/api/v1/me/push-subscriptions/test",
    );
    await dispatchOnce(deps);
    expect(workspace.pushService.received).toEqual([]);
    expect(await deliveryRows(workspace)).toMatchObject([
      { state: "pending", attempt: 0 },
    ]);
    expect(await rowCount(workspace, "push_subscription")).toBe(1);
  });
});

async function expireSessionsOf(
  workspace: PushWorkspace,
  { id }: Person,
): Promise<void> {
  await workspace.pool.query(
    "UPDATE web_session SET expires_at = now() - interval '1 minute' WHERE user_id = $1",
    [id],
  );
}

describe("PushSubscription.tla: no subscription outlives its session", () => {
  test("a subscription whose session expired is skipped by the send, and pruning deletes the session with its subscription", async () => {
    const team = await pushTeam();
    const { workspace, bob, deps } = team;
    await assignToBob(team);
    await fanOut(deps.db);
    const sessionsBefore = await rowCount(workspace, "web_session");
    await expireSessionsOf(workspace, bob);
    await sendDue(deps);
    expect(workspace.pushService.received).toEqual([]);
    await pruneExpired(deps.db);
    expect(await rowCount(workspace, "push_subscription")).toBe(0);
    expect(await rowCount(workspace, "push_delivery")).toBe(0);
    expect(await rowCount(workspace, "web_session")).toBe(sessionsBefore - 1);
  });

  test("a notification for someone whose only session expired queues no push", async () => {
    const team = await pushTeam();
    const { workspace, bob, deps } = team;
    await expireSessionsOf(workspace, bob);
    await assignToBob(team);
    await dispatchOnce(deps);
    expect(await rowCount(workspace, "push_delivery")).toBe(0);
    expect(workspace.pushService.received).toEqual([]);
  });
});

describe("pruning", () => {
  test("removes finished pushes, finished test pushes, and test requests older than the limit's minute, and keeps live subscriptions", async () => {
    const team = await pushTeam();
    const { workspace, bob, deps } = team;
    await assignToBob(team);
    await act(
      workspace,
      bob.credentials,
      "POST",
      "/api/v1/me/push-subscriptions/test",
    );
    await dispatchOnce(deps);
    expect(workspace.pushService.received).toHaveLength(2);
    await workspace.pool.query(
      "UPDATE push_test_request SET requested_at = now() - interval '2 minutes'",
    );
    await pruneExpired(deps.db);
    expect(await rowCount(workspace, "push_delivery")).toBe(0);
    expect(await rowCount(workspace, "push_test")).toBe(0);
    expect(await rowCount(workspace, "push_test_request")).toBe(0);
    expect(await subscriptionsOf(workspace, bob.credentials)).toHaveLength(1);
  });
});

test("the query that reads task summaries for web push checks each recipient", async () => {
  const team = await pushTeam();
  const { workspace, project, ada, bob, laptop, deps } = team;
  const carol = await pushPerson(workspace, "carol");
  await setMember(workspace, project.key, carol.id);
  const carolDevice = deviceOf(workspace.pushService, "carol-laptop");
  await subscribe(workspace, carol.credentials, carolDevice, "desktop");
  const task = await newTask(workspace, ada.credentials, {
    projectId: project.id,
    title: "Release notes",
  });
  await commentOn(
    workspace,
    ada.credentials,
    task.id,
    "@bob @carol please read",
  );
  await fanOut(deps.db);
  const gate = await heldTransaction(workspace);
  await gate.query("LOCK TABLE status IN ACCESS EXCLUSIVE MODE");
  const sending = sendDue(deps);
  settledBeforeTeardown(sending);
  await untilWaitingOnALock(workspace, {
    waiters: [sending],
    blockedBy: gate.pid,
  });
  await gate.query(
    "DELETE FROM project_member WHERE project_id = $1 AND actor_id = $2",
    [project.id, bob.id],
  );
  await gate.end("COMMIT");
  expect(await sending).toBe(2);
  expect(payloadsTo(workspace, laptop)).toEqual([]);
  expect(payloadsTo(workspace, carolDevice)).toHaveLength(1);
  const bobDeliveries = await workspace.pool.query(
    `SELECT d.state, d.last_error FROM push_delivery d
     JOIN push_subscription s ON s.id = d.subscription_id
     WHERE s.user_id = $1`,
    [bob.id],
  );
  expect(bobDeliveries.rows).toEqual([
    { state: "dead", last_error: "task-not-visible" },
  ]);
});

test("the reader check runs after reading comment text for web push", async () => {
  const team = await pushTeam();
  const { workspace, project, ada, bob, laptop, deps } = team;
  const task = await newTask(workspace, ada.credentials, {
    projectId: project.id,
    title: "Release notes",
  });
  await commentOn(workspace, ada.credentials, task.id, "@bob please read");
  await fanOut(deps.db);
  const gate = await heldTransaction(workspace);
  await gate.query("LOCK TABLE comment IN ACCESS EXCLUSIVE MODE");
  const sending = sendDue(deps);
  settledBeforeTeardown(sending);
  await untilWaitingOnALock(workspace, {
    waiters: [sending],
    blockedBy: gate.pid,
  });
  await gate.query(
    "DELETE FROM project_member WHERE project_id = $1 AND actor_id = $2",
    [project.id, bob.id],
  );
  await gate.end("COMMIT");
  expect(await sending).toBe(1);
  expect(payloadsTo(workspace, laptop)).toEqual([]);
  const bobDeliveries = await workspace.pool.query(
    `SELECT d.state, d.last_error FROM push_delivery d
     JOIN push_subscription s ON s.id = d.subscription_id
     WHERE s.user_id = $1`,
    [bob.id],
  );
  expect(bobDeliveries.rows).toEqual([
    { state: "dead", last_error: "task-not-visible" },
  ]);
});
