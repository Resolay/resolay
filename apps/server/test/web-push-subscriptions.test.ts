import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { describe, expect, test, vi } from "vitest";
import { sha256 } from "../src/auth/secrets.ts";
import { database, one } from "../src/db/client.ts";
import { registerPushSubscription } from "../src/push/subscriptions.ts";
import { rotateVapidKeys } from "../src/push/vapid.ts";
import { runAdminCommand } from "./admin-run.ts";
import { type Credentials, secretKey, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import { addAgent, agentToken, personalToken } from "./fixtures.ts";
import {
  deviceOf,
  instanceKey,
  type PushWorkspace,
  pushPerson,
  pushWorkspace,
  register,
  registration,
  rowCount,
  signIn,
  subscribe,
  subscriptionsOf,
} from "./push-fixtures.ts";
import { refused } from "./task-fixtures.ts";

const pushRoutes: [method: string, path: string][] = [
  ["GET", "/api/v1/me/push-subscriptions"],
  ["POST", "/api/v1/me/push-subscriptions"],
  [
    "DELETE",
    "/api/v1/me/push-subscriptions/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  ],
  ["POST", "/api/v1/me/push-subscriptions/test"],
];

function sessionIdHashOf(credentials: Credentials): Buffer {
  if (credentials.kind !== "session") throw new Error("Not a session");
  return sha256(credentials.sessionId);
}

describe("who may use the push subscription routes", () => {
  test("push subscription changes require a session, and the other routes require a human", async () => {
    const workspace = await pushWorkspace();
    const agent = await agentToken(
      workspace,
      await addAgent(workspace, "builder"),
    );
    const body = registration(
      deviceOf(workspace.pushService, "agent"),
      await instanceKey(workspace),
    );
    for (const [method, path] of pushRoutes) {
      refused(
        await send(workspace.app, method, path, {
          as: agent,
          ...(method === "POST" && { body }),
        }),
        method === "POST" &&
          (path === "/api/v1/me/push-subscriptions" ||
            path === "/api/v1/me/push-subscriptions/test")
          ? "session-required"
          : "humans-only",
      );
    }
  });

  test("registering and testing need a signed-in session, and a personal token can still list", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const token = await personalToken(workspace, ada.credentials, [
      "read",
      "tasks:write",
    ]);
    refused(
      await register(
        workspace,
        token,
        registration(
          deviceOf(workspace.pushService, "token"),
          await instanceKey(workspace),
        ),
      ),
      "session-required",
    );
    refused(
      await send(workspace.app, "POST", "/api/v1/me/push-subscriptions/test", {
        as: token,
      }),
      "session-required",
    );
    await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "laptop"),
    );
    expect(
      (await subscriptionsOf(workspace, token)).map(({ current }) => current),
    ).toEqual([false]);
  });
});

describe("registering a push subscription", () => {
  test("stores the endpoint and keys sealed, and lists the subscription as current only in its own session", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const laptop = deviceOf(workspace.pushService, "laptop");
    const created = await subscribe(
      workspace,
      ada.credentials,
      laptop,
      "mobile",
    );
    expect(created).toMatchObject({
      channel: "mobile",
      endpointHint: new URL(laptop.endpoint).host,
      current: true,
    });
    expect(await subscriptionsOf(workspace, ada.credentials)).toEqual([
      created,
    ]);
    const elsewhere = await signIn(workspace, ada);
    expect(await subscriptionsOf(workspace, elsewhere)).toEqual([
      { ...created, current: false },
    ]);
    const { rows } = await workspace.pool.query<{
      endpoint: Buffer;
      keys: Buffer;
    }>("SELECT endpoint, keys FROM push_subscription");
    const stored = Buffer.concat(
      rows.flatMap(({ endpoint, keys }) => [endpoint, keys]),
    ).toString("latin1");
    expect(stored).not.toContain(laptop.endpoint);
    expect(stored).not.toContain(laptop.browser.keys.p256dh);
    expect(stored).not.toContain(laptop.browser.keys.auth);
  });

  test("registering the same data again in the same session returns the same row", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const laptop = deviceOf(workspace.pushService, "laptop");
    const created = await subscribe(workspace, ada.credentials, laptop);
    const again = await register(
      workspace,
      ada.credentials,
      registration(laptop, await instanceKey(workspace)),
    );
    expect(again.status).toBe(200);
    expect(again.body).toEqual(created);
    expect(await rowCount(workspace, "push_subscription")).toBe(1);
  });

  test("a new subscription in the same session replaces the session's old row", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const first = await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "first"),
    );
    const second = await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "second"),
    );
    expect(second.id).not.toBe(first.id);
    expect(await subscriptionsOf(workspace, ada.credentials)).toEqual([second]);
  });

  test("the same endpoint with new keys replaces the row", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const laptop = deviceOf(workspace.pushService, "laptop");
    const first = await subscribe(workspace, ada.credentials, laptop);
    const second = await subscribe(workspace, ada.credentials, {
      ...deviceOf(workspace.pushService, "laptop"),
      endpoint: laptop.endpoint,
    });
    expect(second.id).not.toBe(first.id);
    expect(await rowCount(workspace, "push_subscription")).toBe(1);
  });

  test("a second person registering the same endpoint removes the first person's row", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const bob = await pushPerson(workspace, "bob");
    const shared = deviceOf(workspace.pushService, "shared");
    await subscribe(workspace, ada.credentials, shared);
    const bobs = await subscribe(workspace, bob.credentials, shared);
    expect(await subscriptionsOf(workspace, ada.credentials)).toEqual([]);
    expect(await subscriptionsOf(workspace, bob.credentials)).toEqual([bobs]);
  });

  test("two people registering the same endpoint at once both get 201 as if one went first, and only the later one's row stays", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const bob = await pushPerson(workspace, "bob");
    const key = await instanceKey(workspace);
    for (let round = 0; round < 10; round += 1) {
      const shared = registration(
        deviceOf(workspace.pushService, `shared-${round}`),
        key,
      );
      const answers = await Promise.all([
        register(workspace, ada.credentials, shared),
        register(workspace, bob.credentials, shared),
      ]);
      expect(answers.map(({ status }) => status)).toEqual([201, 201]);
      const kept = [
        ...(await subscriptionsOf(workspace, ada.credentials)),
        ...(await subscriptionsOf(workspace, bob.credentials)),
      ];
      expect(kept).toHaveLength(1);
      expect(answers.map(({ body }) => body)).toContainEqual(kept[0]);
      expect(await rowCount(workspace, "push_subscription")).toBe(1);
    }
  });

  const blocked: [string, string][] = [
    [
      "plain http to a host the operator did not allow",
      "http://push.example.test/send/1",
    ],
    ["https to a private address", "https://127.0.0.2/send/1"],
    ["https to a private address in octal notation", "https://0177.0.0.2/s"],
    ["https to a private address in decimal notation", "https://2130706434/s"],
    ["https to a private address in hex notation", "https://0x7f000002/s"],
    ["https to a private address in short notation", "https://127.2/s"],
    ["https to an IPv4-compatible IPv6 address", "https://[::7f00:2]/s"],
    ["https to a NAT64 address", "https://[64:ff9b::7f00:2]/s"],
  ];

  test.each(blocked)(
    "an endpoint over %s is refused with egress-blocked and stores nothing",
    async (_, endpoint) => {
      const workspace = await pushWorkspace();
      const ada = await pushPerson(workspace, "ada");
      refused(
        await register(workspace, ada.credentials, {
          ...registration(
            deviceOf(workspace.pushService, "blocked"),
            await instanceKey(workspace),
          ),
          endpoint,
        }),
        "egress-blocked",
      );
      expect(await rowCount(workspace, "push_subscription")).toBe(0);
    },
  );

  test("a p256dh key that is not a point on P-256 is refused as invalid", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const device = deviceOf(workspace.pushService, "broken");
    const notOnTheCurve = Buffer.concat([
      Buffer.of(4),
      Buffer.alloc(64, 1),
    ]).toString("base64url");
    const sent = await register(workspace, ada.credentials, {
      ...registration(device, await instanceKey(workspace)),
      keys: { ...device.browser.keys, p256dh: notOnTheCurve },
    });
    expect(refused(sent, "validation").errors).toEqual([
      expect.objectContaining({ in: "body", pointer: "/keys/p256dh" }),
    ]);
    expect(await rowCount(workspace, "push_subscription")).toBe(0);
  });
});

describe("removing a push subscription", () => {
  test("a person removes their own subscription, and another person's or an unknown ID is not found", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const bob = await pushPerson(workspace, "bob");
    const adas = await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "ada"),
    );
    const path = `/api/v1/me/push-subscriptions/${adas.id}`;
    refused(
      await send(workspace.app, "DELETE", path, { as: bob.credentials }),
      "not-found",
    );
    expect(await subscriptionsOf(workspace, ada.credentials)).toEqual([adas]);
    const removed = await send(workspace.app, "DELETE", path, {
      as: ada.credentials,
    });
    expect(removed.status).toBe(204);
    expect(await subscriptionsOf(workspace, ada.credentials)).toEqual([]);
    refused(
      await send(workspace.app, "DELETE", path, { as: ada.credentials }),
      "not-found",
    );
  });
});

describe("the test push route", () => {
  async function testRequest(workspace: PushWorkspace, as: Credentials) {
    return send(workspace.app, "POST", "/api/v1/me/push-subscriptions/test", {
      as,
    });
  }

  async function queuedTests(workspace: PushWorkspace): Promise<number> {
    const { rows } = await workspace.pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM push_test",
    );
    return rows[0]?.count ?? 0;
  }

  test("queues one test per subscription and answers 202 three times, then 429 with Retry-After on the fourth request within a minute", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const phone = await signIn(workspace, ada);
    await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "laptop"),
    );
    await subscribe(
      workspace,
      phone,
      deviceOf(workspace.pushService, "phone"),
      "mobile",
    );
    for (const _ of [1, 2, 3]) {
      expect((await testRequest(workspace, ada.credentials)).status).toBe(202);
    }
    expect(await queuedTests(workspace)).toBe(6);
    const fourth = await testRequest(workspace, phone);
    refused(fourth, "too-many-attempts");
    const retryAfter = Number(fourth.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(await queuedTests(workspace)).toBe(6);
  });

  test("every answer carries the endpoint limit headers: the limit of three, the requests left in the minute, when the minute's requests have all expired, and the name pushSubscriptionTest, and no X-RateLimit-Requests headers", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const started = Date.now();
    const answers = [];
    for (const _ of [1, 2, 3, 4]) {
      const sent = await testRequest(workspace, ada.credentials);
      answers.push({
        status: sent.status,
        limit: sent.headers.get("x-ratelimit-endpoint-requests-limit"),
        remaining: sent.headers.get("x-ratelimit-endpoint-requests-remaining"),
        name: sent.headers.get("x-ratelimit-endpoint-name"),
        requestsLimit: sent.headers.get("x-ratelimit-requests-limit"),
      });
      const reset = Number(
        sent.headers.get("x-ratelimit-endpoint-requests-reset"),
      );
      expect(Number.isInteger(reset)).toBe(true);
      expect(reset).toBeGreaterThan(started + 59_000);
      expect(reset).toBeLessThanOrEqual(Date.now() + 60_000);
    }
    const answer = (status: number, remaining: string) => ({
      status,
      limit: "3",
      remaining,
      name: "pushSubscriptionTest",
      requestsLimit: null,
    });
    expect(answers).toEqual([
      answer(202, "2"),
      answer(202, "1"),
      answer(202, "0"),
      answer(429, "0"),
    ]);
  });

  test("a person with no subscriptions gets 202, and each of those requests counts toward the limit", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const bob = await pushPerson(workspace, "bob");
    for (const _ of [1, 2, 3]) {
      expect((await testRequest(workspace, ada.credentials)).status).toBe(202);
    }
    refused(await testRequest(workspace, ada.credentials), "too-many-attempts");
    expect((await testRequest(workspace, bob.credentials)).status).toBe(202);
    expect(await queuedTests(workspace)).toBe(0);
  });
});

async function lockWaiters(workspace: PushWorkspace): Promise<number> {
  const { rows } = await workspace.pool.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
  );
  return rows[0]?.count ?? 0;
}

describe("PushSubscription.tla: every stored subscription uses the current key", () => {
  test("registering with a key that is not current answers vapid-key-changed and stores nothing", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const laptop = await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "laptop"),
    );
    const notCurrent = randomBytes(65).toString("base64url");
    refused(
      await register(
        workspace,
        ada.credentials,
        registration(deviceOf(workspace.pushService, "other"), notCurrent),
      ),
      "vapid-key-changed",
    );
    expect(await subscriptionsOf(workspace, ada.credentials)).toEqual([laptop]);
  });

  test("when rotation commits first, a registration under the old key gets vapid-key-changed", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const oldKey = await instanceKey(workspace);
    await rotateVapidKeys(database(workspace.pool), secretKey);
    refused(
      await register(
        workspace,
        ada.credentials,
        registration(deviceOf(workspace.pushService, "laptop"), oldKey),
      ),
      "vapid-key-changed",
    );
    expect(await rowCount(workspace, "push_subscription")).toBe(0);
    expect(await instanceKey(workspace)).not.toBe(oldKey);
  });

  test("when a registration holds the key's share lock first, rotation waits for it and then deletes its row", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const db = database(workspace.pool);
    const request = registration(
      deviceOf(workspace.pushService, "laptop"),
      await instanceKey(workspace),
    );
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const holdsLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const registering = db.transaction(async (tx) => {
      const registered = await registerPushSubscription(
        tx,
        secretKey,
        { userId: ada.id, sessionIdHash: sessionIdHashOf(ada.credentials) },
        request,
      );
      locked();
      await released;
      return registered;
    });
    await holdsLock;
    let rotated = false;
    const rotating = rotateVapidKeys(db, secretKey).then((result) => {
      rotated = true;
      return result;
    });
    while (!rotated && (await lockWaiters(workspace)) === 0) await sleep(10);
    const rotatedWhileRegistering = rotated;
    release();
    expect(rotatedWhileRegistering).toBe(false);
    expect((await registering).kind).toBe("registered");
    expect(await rotating).toEqual({ deletedSubscriptions: 1 });
    expect(await rowCount(workspace, "push_subscription")).toBe(0);
  });
});

describe("PushSubscription.tla: no subscription outlives its session", () => {
  test("signing out deletes the session's subscription and leaves the person's other sessions' subscriptions", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const phone = await signIn(workspace, ada);
    await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "laptop"),
    );
    const phones = await subscribe(
      workspace,
      phone,
      deviceOf(workspace.pushService, "phone"),
    );
    const out = await send(workspace.app, "POST", "/api/v1/auth/logout", {
      as: ada.credentials,
    });
    expect(out.status).toBe(204);
    expect(await subscriptionsOf(workspace, phone)).toEqual([phones]);
  });

  test("deactivating a person ends their sessions and deletes every subscription of theirs", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "laptop"),
    );
    await subscribe(
      workspace,
      await signIn(workspace, ada),
      deviceOf(workspace.pushService, "phone"),
    );
    const sent = await send(workspace.app, "PATCH", `/api/v1/users/${ada.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    expect(sent.status).toBe(200);
    expect(await rowCount(workspace, "push_subscription")).toBe(0);
  });

  test("push registration completes while shell deactivation waits for its session, then deactivation removes the subscription", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const sessionIdHash = sessionIdHashOf(ada.credentials);
    const request = registration(
      deviceOf(workspace.pushService, "laptop"),
      await instanceKey(workspace),
    );
    let deactivation: Promise<PromiseSettledResult<string>[]> | undefined;
    const registered = await database(workspace.pool)
      .transaction(async (tx) => {
        const { rows } = await tx.execute<{ pid: number }>(sql`
          SELECT pg_backend_pid() AS pid FROM web_session
          WHERE id_hash = ${sessionIdHash} FOR NO KEY UPDATE
        `);
        const { pid } = one(rows);
        deactivation = Promise.allSettled([
          runAdminCommand(workspace.url, [
            "deactivate",
            "--email",
            "ada@example.test",
          ]),
        ]);
        await vi.waitFor(
          async () => {
            const waiting = await workspace.pool.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
              [pid],
            );
            expect(waiting.rowCount).toBe(1);
          },
          { timeout: 3000 },
        );
        return registerPushSubscription(
          tx,
          secretKey,
          { userId: ada.id, sessionIdHash },
          request,
        );
      })
      .finally(async () => {
        await deactivation;
      });
    expect(registered.kind).toBe("registered");
    expect(await deactivation).toEqual([
      {
        status: "fulfilled",
        value: expect.stringContaining("Deactivated ada@example.test"),
      },
    ]);
    expect(await rowCount(workspace, "push_subscription")).toBe(0);
  });
});

describe("signing in again in a browser that has a session", () => {
  const signedOut = async (workspace: PushWorkspace, had: Credentials) =>
    refused(
      await send(workspace.app, "GET", "/api/v1/me", { as: had }),
      "unauthenticated",
    );

  test("a password sign-in by the same person ends the session that the browser had and moves its push subscription to the new session", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const subscription = await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "laptop"),
    );
    const again = await signIn(workspace, ada, ada.credentials);
    await signedOut(workspace, ada.credentials);
    expect(await subscriptionsOf(workspace, again)).toEqual([subscription]);
  });

  test("a password sign-in by another person ends the session that the browser had and deletes its push subscription", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const bob = await pushPerson(workspace, "bob");
    await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "laptop"),
    );
    const asBob = await signIn(workspace, bob, ada.credentials);
    await signedOut(workspace, ada.credentials);
    expect(await subscriptionsOf(workspace, asBob)).toEqual([]);
    expect(await rowCount(workspace, "push_subscription")).toBe(0);
  });

  test("a push registration that holds the session that the browser had finishes before a sign-in moves its subscription to the new session", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const sessionIdHash = sessionIdHashOf(ada.credentials);
    const request = registration(
      deviceOf(workspace.pushService, "laptop"),
      await instanceKey(workspace),
    );
    const again = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`SELECT FROM web_session WHERE id_hash = ${sessionIdHash} FOR NO KEY UPDATE`,
        ),
      request: () => signIn(workspace, ada, ada.credentials),
      beforeCommit: (tx) =>
        registerPushSubscription(
          tx,
          secretKey,
          { userId: ada.id, sessionIdHash },
          request,
        ),
    });
    expect(await subscriptionsOf(workspace, again)).toMatchObject([
      { current: true },
    ]);
  });
});
