import {
  Comment,
  Notification,
  type NotificationCategory,
  type PushChannel,
  PushPayload,
  page,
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
import { newVapidKeys } from "../src/push/vapid.ts";
import { parseSecretKey, type SecretKey } from "../src/secret-box.ts";
import { type Credentials, dispatcherFor, publicUrl, send } from "./client.ts";
import { createProject, setMember } from "./fixtures.ts";
import { verifiedVapidClaims } from "./push-browser.ts";
import {
  type Device,
  deviceOf,
  instanceKey,
  type Person,
  type PushWorkspace,
  pushPerson,
  pushWorkspace,
  signIn,
  storedSubscriptionCount,
  subscribe,
  subscriptionsOf,
} from "./push-fixtures.ts";
import type { Received } from "./receiver.ts";
import {
  newTask,
  patchTask,
  projectWithStatuses,
  type TestProject,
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

async function inboxOf(
  workspace: PushWorkspace,
  as: Credentials,
): Promise<Notification[]> {
  const sent = await send(
    workspace.app,
    "GET",
    "/api/v1/notifications?includeSnoozed=true",
    { as },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return page(Notification).parse(sent.body).data;
}

async function act(
  workspace: PushWorkspace,
  as: Credentials,
  method: string,
  path: string,
  body?: unknown,
): Promise<void> {
  const sent = await send(workspace.app, method, path, {
    as,
    ...(body === undefined ? {} : { body }),
  });
  expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
}

async function commentOn(
  workspace: PushWorkspace,
  as: Credentials,
  ref: string,
  body: string,
): Promise<Comment> {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/tasks/${ref}/comments`,
    { as, body: { body } },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return Comment.parse(sent.body);
}

describe("the push service's answer", () => {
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
      `ada commented on ENG-1 ${title}\n${"😀".repeat(500)}`.startsWith(
        body.slice(0, -1),
      ),
    ).toBe(true);
  });
});

const titleOfCategory: Record<NotificationCategory, string> = {
  assignments: "ENG-1 Alpha",
  mentions: "ENG-2 Beta",
  commentsAndReplies: "ENG-3 Gamma",
  statusChanges: "ENG-4 Delta",
};
const categories = Object.keys(titleOfCategory) as NotificationCategory[];

async function oneNotificationPerCategory({
  workspace,
  project,
  ada,
  bob,
}: PushTeam): Promise<void> {
  await newTask(workspace, ada.credentials, {
    projectId: project.id,
    title: "Alpha",
    assigneeId: bob.id,
  });
  await newTask(workspace, ada.credentials, {
    projectId: project.id,
    title: "Beta",
    description: "Over to @bob",
  });
  const gamma = await newTask(workspace, bob.credentials, {
    projectId: project.id,
    title: "Gamma",
  });
  const delta = await newTask(workspace, bob.credentials, {
    projectId: project.id,
    title: "Delta",
  });
  await commentOn(workspace, ada.credentials, gamma.id, "Noted");
  written(
    await patchTask(workspace, ada.credentials, delta.id, {
      statusId: project.statuses.done,
    }),
  );
}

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

describe("exit criterion 3: the desktop and mobile columns of the preference grid", () => {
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
      url: "https://resolay.test/settings/notifications",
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
    expect(await storedSubscriptionCount(workspace)).toBe(1);
  });
});

async function rowCount(
  workspace: PushWorkspace,
  table: "push_delivery" | "push_test" | "push_test_request" | "web_session",
): Promise<number> {
  const { rows } = await workspace.pool.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM ${table}`,
  );
  return rows[0]?.count ?? 0;
}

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
    expect(await storedSubscriptionCount(workspace)).toBe(0);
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
