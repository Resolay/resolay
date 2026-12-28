import { randomBytes, randomUUID } from "node:crypto";
import { setGlobalProxyFromEnv } from "node:http";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { createSecureContext } from "node:tls";
import { WebhookWithSecret } from "@resolay/schema";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { Webhook, WebhookVerificationError } from "standardwebhooks";
import { afterAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import {
  dispatchOnce,
  fanOut,
  type InFlight,
  maxAttempts,
  maxInFlightPerQueue,
  maxInFlightPerReceiver,
  pruneExpired,
  retryDelaysSeconds,
  sendDue,
  startDispatcher,
  startDue,
} from "../src/events/dispatcher.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import { httpPost, readResponseBytes } from "../src/events/http-post.ts";
import {
  newEvent,
  systemActor,
  transactWithEvents,
} from "../src/events/log.ts";
import {
  isSecretAuthenticationFailure,
  open,
  parseSecretKey,
  type SecretKey,
  seal,
} from "../src/secret-box.ts";
import {
  appFor,
  dispatcherFor,
  loopbackAllowed,
  secretKey,
  send,
} from "./client.ts";
import { closePool } from "./database.ts";
import { databaseTime, expectRetryScheduled } from "./delivery-claims.ts";
import { holdDispatcherPoll } from "./dispatcher-poll.ts";
import { stubLookup } from "./dns.ts";
import { requestDuringChange } from "./during-lock.ts";
import { addUser, setUpWorkspace, type Workspace } from "./fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { trustLoopbackCertificate } from "./loopback-tls.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { type Received, startReceiver } from "./receiver.ts";

async function subscribe(
  workspace: Workspace,
  url: string,
  types: string[] = [],
): Promise<WebhookWithSecret> {
  const sent = await send(workspace.app, "POST", "/api/v1/webhooks", {
    as: workspace.admin,
    body: { resource: "workspace", url, filter: { types } },
  });
  expect(sent.status).toBe(201);
  return WebhookWithSecret.parse(sent.body);
}

async function appendEvents(workspace: Workspace, count: number) {
  const db = database(workspace.pool);
  const system = await systemActor(db);
  await transactWithEvents(db, async () => ({
    result: undefined,
    events: Array.from({ length: count }, () => {
      const id = randomUUID();
      return newEvent(
        "webhook.disabled",
        system,
        { type: "webhook", id },
        {
          object: { id, ownerId: system.id, disabledReason: "paused" },
        },
      );
    }),
  }));
}

async function expectWebhookBudgetRefused(
  workspace: Workspace,
  subscriptionId: string,
  before: string,
  after: string,
) {
  const { rows } = await workspace.pool.query(
    "SELECT state, attempt, last_status, last_error FROM webhook_delivery WHERE subscription_id = $1",
    [subscriptionId],
  );
  expect(rows).toEqual([
    {
      state: "pending",
      attempt: 1,
      last_status: null,
      last_error: "delivery-send-budget-exhausted",
    },
  ]);
  await expectRetryScheduled(
    workspace,
    "webhook_delivery",
    before,
    after,
    retryDelaysSeconds[0],
  );
}

const lostKey = randomBytes(32) as SecretKey;
const sealedUnderLostKey = seal(lostKey, "whsec_unreadable");
const truncated = sealedUnderLostKey.subarray(0, 27);

function storedHeader(sealedValue: Buffer): string {
  return JSON.stringify([
    { name: "Authorization", sealedValue: sealedValue.toString("base64") },
  ]);
}

const unreadableSecretError =
  "The signing secret does not open with RESOLAY_SECRET_KEY. Restore the key it was saved with, or rotate the signing secret.";
const unreadableHeaderError =
  "A custom header does not open with RESOLAY_SECRET_KEY. Restore the key it was saved with, or enter the custom headers again.";

async function queueLastAttempt(
  workspace: Workspace,
  column: "signing_secret" | "custom_headers",
  value: Buffer | string,
) {
  await workspace.pool.query(`UPDATE webhook_subscription SET ${column} = $1`, [
    value,
  ]);
  await addUser(workspace, "mia");
  await fanOut(database(workspace.pool));
  await workspace.pool.query("UPDATE webhook_delivery SET attempt = $1", [
    maxAttempts - 1,
  ]);
}

async function onlyDelivery(workspace: Workspace) {
  const { rows } = await workspace.pool.query(
    `SELECT d.state, d.attempt, d.last_error, s.disabled_reason
      FROM webhook_delivery d JOIN webhook_subscription s ON s.id = d.subscription_id`,
  );
  return rows;
}

async function rotate(
  workspace: Workspace,
  id: string,
): Promise<WebhookWithSecret> {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/webhooks/${id}/rotate-secret`,
    { as: workspace.admin },
  );
  expect(sent.status).toBe(200);
  return WebhookWithSecret.parse(sent.body);
}

async function previousSecret(workspace: Workspace): Promise<Buffer | null> {
  const { rows } = await workspace.pool.query(
    "SELECT previous_secret FROM webhook_subscription",
  );
  expect(rows).toHaveLength(1);
  return rows[0].previous_secret;
}

function signatureCount(delivery: Received | undefined): number {
  return String(delivery?.headers["webhook-signature"]).split(" ").length;
}

function verifies(secret: string, delivery: Received | undefined): boolean {
  if (!delivery) throw new Error("There is no delivery to verify");
  const headers = Object.fromEntries(
    Object.entries(delivery.headers).map(([name, value]) => [
      name,
      String(value),
    ]),
  );
  try {
    new Webhook(secret).verify(delivery.body, headers);
    return true;
  } catch (error) {
    if (error instanceof WebhookVerificationError) return false;
    throw error;
  }
}

const sockets: Socket[] = [];
afterAll(() => {
  for (const socket of sockets) socket.destroy();
});

async function startEndlessResponder(
  firstChunk: string,
  { trickle = true } = {},
) {
  let connectionClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    connectionClosed = resolve;
  });
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.resume();
    socket.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n");
    if (firstChunk !== "") {
      socket.write(`${firstChunk.length.toString(16)}\r\n${firstChunk}\r\n`);
    }
    const timer = trickle
      ? setInterval(() => socket.write("1\r\nx\r\n"), 20)
      : undefined;
    socket.on("close", () => {
      clearInterval(timer);
      connectionClosed();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    connectionClosedWithin: (milliseconds: number) =>
      Promise.race([
        closed.then(() => true),
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), milliseconds),
        ),
      ]),
  };
}

describe("webhook hardening", () => {
  test("a webhook whose renewal uses up its send budget skips setup and records a retry while its claim is live", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const url = new URL(receiver.url);
    url.hostname = "receiver.example.test";
    const egressAllow = parseEgressAllow(url.hostname);
    const app = appFor(workspace, { egressAllow });
    const budgetMs = 40_000;
    const leaseMs = 60_000;
    let now = 0;
    const resolve = vi.fn(() => {
      now += leaseMs - budgetMs;
      return [{ address: "127.0.0.1", family: 4 }];
    });
    resolve.mockImplementationOnce(() => [{ address: "127.0.0.1", family: 4 }]);
    stubLookup(url.hostname, resolve);
    const hook = await subscribe({ ...workspace, app }, url.href);
    await appendEvents(workspace, 1);
    const deps = dispatcherFor(workspace, egressAllow);
    let renewing = false;
    deps.monotonicNow = () => {
      renewing = true;
      return now;
    };
    await fanOut(deps.db);
    const transaction = deps.db.transaction.bind(deps.db);
    deps.db.transaction = async (work, config) => {
      const isRenewal = renewing;
      renewing = false;
      if (now >= leaseMs) {
        await workspace.pool.query(
          "UPDATE webhook_delivery SET next_attempt_at = clock_timestamp() WHERE subscription_id = $1",
          [hook.id],
        );
      }
      const result = await transaction(work, config);
      if (isRenewal && now === 0) {
        const { rows } = await workspace.pool.query(
          "SELECT next_attempt_at > clock_timestamp() AS live FROM webhook_delivery WHERE subscription_id = $1",
          [hook.id],
        );
        expect(rows).toEqual([{ live: true }]);
        now += budgetMs;
      }
      return result;
    };

    const before = await databaseTime(workspace);
    expect(await sendDue(deps)).toBe(1);
    const after = await databaseTime(workspace);
    expect(receiver.requestsStarted).toBe(0);
    await expectWebhookBudgetRefused(workspace, hook.id, before, after);
    expect(resolve).toHaveBeenCalledOnce();
  });

  test.each([
    ["a monotonic stall despite a backward wall clock jump", 40_000, -40_000],
    ["a suspend visible only to the wall clock", 0, 61_000],
  ] as const)(
    "a webhook refuses the write after %s during DNS and can retry",
    async (_cause, monotonicMs, wallMs) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      const url = new URL(receiver.url);
      url.hostname = "receiver.example.test";
      const egressAllow = parseEgressAllow(url.hostname);
      const app = appFor(workspace, { egressAllow });
      let monotonic = 0;
      let wall = 0;
      let stallDuringLookup = false;
      const resolve = vi.fn(() => {
        if (stallDuringLookup) {
          monotonic += monotonicMs;
          wall += wallMs;
        }
        return [{ address: "127.0.0.1", family: 4 }];
      });
      stubLookup(url.hostname, resolve);
      const hook = await subscribe({ ...workspace, app }, url.href);
      await appendEvents(workspace, 1);
      const deps = {
        ...dispatcherFor(workspace, egressAllow),
        monotonicNow: () => monotonic,
        wallNow: () => wall,
      };
      await fanOut(deps.db);

      stallDuringLookup = true;
      const before = await databaseTime(workspace);
      expect(await sendDue(deps)).toBe(1);
      const after = await databaseTime(workspace);
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(receiver.requestsStarted).toBe(0);
      await expectWebhookBudgetRefused(workspace, hook.id, before, after);

      await workspace.pool.query(
        "UPDATE webhook_delivery SET next_attempt_at = now() WHERE subscription_id = $1",
        [hook.id],
      );
      stallDuringLookup = false;
      expect(await sendDue(deps)).toBe(1);
      expect(receiver.received).toHaveLength(1);
      expect(receiver.received[0]?.headers["resolay-delivery-attempt"]).toBe(
        "2",
      );
    },
  );

  test("a webhook rechecks its send budget after the TLS handshake", async () => {
    const workspace = await setUpWorkspace();
    const tls = trustLoopbackCertificate();
    const context = createSecureContext(tls);
    let now = 0;
    const onClientHello = vi.fn(() => {
      now += 40_000;
    });
    const receiver = await startReceiver({
      ...tls,
      SNICallback(_hostname, done) {
        onClientHello();
        done(null, context);
      },
    });
    const url = new URL(receiver.url);
    url.hostname = "localhost";
    stubLookup(url.hostname, () => [{ address: "127.0.0.1", family: 4 }]);
    const hook = await subscribe(workspace, url.href);
    await appendEvents(workspace, 1);
    const deps = { ...dispatcherFor(workspace), monotonicNow: () => now };
    await fanOut(deps.db);

    const before = await databaseTime(workspace);
    expect(await sendDue(deps)).toBe(1);
    const after = await databaseTime(workspace);
    expect(onClientHello).toHaveBeenCalledOnce();
    expect(receiver.requestsStarted).toBe(0);
    await expectWebhookBudgetRefused(workspace, hook.id, before, after);
  });

  test("a webhook with time left in its lease can write over an established TLS connection", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver(trustLoopbackCertificate());
    await subscribe(workspace, receiver.url);
    await appendEvents(workspace, 1);
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toHaveLength(1);
  });

  test("a webhook saved with a public DNS answer is refused at delivery when the next answer is private", async () => {
    const workspace = await setUpWorkspace();
    onTestFinished(() => closePool(workspace.pool));
    const receiver = await startReceiver(trustLoopbackCertificate());
    const url = new URL(receiver.url);
    url.hostname = "receiver.example.test";
    let address = "203.0.113.10";
    const resolve = vi.fn(() => [{ address, family: 4 }]);
    stubLookup(url.hostname, resolve);
    const hook = await subscribe(workspace, url.href);
    expect(resolve).toHaveBeenCalledOnce();

    address = "127.0.0.1";
    await appendEvents(workspace, 1);
    await dispatchOnce(dispatcherFor(workspace, parseEgressAllow(undefined)));

    const { rows } = await workspace.pool.query(
      "SELECT state, attempt, last_status, last_error FROM webhook_delivery WHERE subscription_id = $1",
      [hook.id],
    );
    expect(rows).toEqual([
      {
        state: "pending",
        attempt: 1,
        last_status: null,
        last_error: "egress-blocked",
      },
    ]);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(receiver.received).toHaveLength(0);
  });

  test("checked HTTP and HTTPS requests ignore environment proxies", async () => {
    const http = await startReceiver();
    const https = await startReceiver(trustLoopbackCertificate());
    let proxyConnections = 0;
    const proxy = createServer((socket) => {
      proxyConnections += 1;
      socket.on("error", () => {});
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const { port } = proxy.address() as AddressInfo;
    const proxyUrl = `http://127.0.0.1:${port}`;
    vi.stubEnv("HTTP_PROXY", proxyUrl);
    vi.stubEnv("HTTPS_PROXY", proxyUrl);
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("http_proxy", undefined);
    vi.stubEnv("https_proxy", undefined);
    vi.stubEnv("no_proxy", undefined);
    const restore = setGlobalProxyFromEnv();
    onTestFinished(() => {
      restore();
      vi.unstubAllEnvs();
      proxy.close();
    });

    const blocked = new URL(https.url);
    blocked.hostname = "localhost";
    expect(
      await httpPost(blocked, {}, "{}", parseEgressAllow(undefined), 2000),
    ).toEqual({ kind: "failed", error: "egress-blocked" });
    expect(https.received).toHaveLength(0);

    for (const receiver of [http, https]) {
      const url = new URL(receiver.url);
      url.hostname = "localhost";
      expect(
        await httpPost(url, {}, "{}", parseEgressAllow("localhost"), 2000),
      ).toMatchObject({ kind: "response", status: 204 });
      expect(receiver.received).toHaveLength(1);
    }
    expect(proxyConnections).toBe(0);
  });

  test("a deactivated owner's subscriptions receive nothing, queued deliveries included", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    const receiver = await startReceiver();
    await addOlderWebhook(workspace, ada.credentials, { url: receiver.url });
    await addUser(workspace, "mia");
    await fanOut(database(workspace.pool));
    await send(workspace.app, "PATCH", `/api/v1/users/${ada.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    await addUser(workspace, "noah");
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toHaveLength(0);
  });

  test("the delivery timeout is a deadline, not an idle timeout", async () => {
    const trickler = createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
      socket.write("HTTP/1.1 200 OK\r\n");
      const timer = setInterval(() => socket.write("X-Slow: 1\r\n"), 50);
      socket.on("close", () => clearInterval(timer));
    });
    await new Promise<void>((resolve) =>
      trickler.listen(0, "127.0.0.1", resolve),
    );
    const { port } = trickler.address() as AddressInfo;
    const started = Date.now();
    const result = await httpPost(
      new URL(`http://127.0.0.1:${port}/`),
      {},
      "{}",
      loopbackAllowed,
      300,
    );
    trickler.close();
    expect(result).toEqual({ kind: "failed", error: "timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("a response that dies before its body ends counts as a failed attempt instead of hanging the dispatcher", async () => {
    const halfAnswer = createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
      socket.end("HTTP/1.1 200 OK\r\ncontent-length: 20\r\n\r\nhalf");
    });
    await new Promise<void>((resolve) =>
      halfAnswer.listen(0, "127.0.0.1", resolve),
    );
    const { port } = halfAnswer.address() as AddressInfo;
    const result = await httpPost(
      new URL(`http://127.0.0.1:${port}/`),
      {},
      "{}",
      loopbackAllowed,
      30_000,
      { readBody: true },
    );
    halfAnswer.close();
    expect(result.kind).toBe("failed");
  });

  test("an ignored response body is not read past the status line", async () => {
    const endless = await startEndlessResponder("");
    const result = await httpPost(
      new URL(endless.url),
      {},
      "{}",
      loopbackAllowed,
      30_000,
    );
    expect(result).toMatchObject({ kind: "response", status: 200, body: "" });
    expect(await endless.connectionClosedWithin(2000)).toBe(true);
  });

  test("a response body is read up to the limit, then the connection is closed", async () => {
    const endless = await startEndlessResponder(
      "a".repeat(readResponseBytes + 500),
    );
    const result = await httpPost(
      new URL(endless.url),
      {},
      "{}",
      loopbackAllowed,
      30_000,
      { readBody: true },
    );
    expect(result).toMatchObject({
      kind: "response",
      status: 200,
      body: "a".repeat(readResponseBytes),
    });
    expect(await endless.connectionClosedWithin(2000)).toBe(true);
  });

  test("a chat response closes when its preview reaches exactly the limit", async () => {
    const preview = "a".repeat(readResponseBytes);
    const endless = await startEndlessResponder(preview, { trickle: false });
    const result = await httpPost(
      new URL(endless.url),
      {},
      "{}",
      loopbackAllowed,
      2000,
      { readBody: true },
    );
    expect(result).toMatchObject({
      kind: "response",
      status: 200,
      body: preview,
    });
    expect(await endless.connectionClosedWithin(2000)).toBe(true);
  });

  test.each([
    "0177.0.0.1",
    "2130706433",
    "0x7f000001",
    "127.1",
    "[::ffff:7f00:1]",
    "[::7f00:1]",
    "[64:ff9b::7f00:1]",
  ])("a send to %s is refused as a private address", async (host) => {
    const receiver = await startReceiver();
    const { port } = new URL(receiver.url);
    const result = await httpPost(
      new URL(`https://${host}:${port}/hook`),
      {},
      "{}",
      parseEgressAllow(undefined),
      2000,
    );
    expect(result).toEqual({ kind: "failed", error: "egress-blocked" });
    expect(receiver.received).toHaveLength(0);
  });

  test("a large backlog on one subscription does not starve another", async () => {
    const workspace = await setUpWorkspace();
    const busy = await startReceiver();
    const quiet = await startReceiver();
    await subscribe(workspace, busy.url);
    await appendEvents(workspace, 150);
    await subscribe(workspace, quiet.url);
    await appendEvents(workspace, 1);
    await fanOut(database(workspace.pool));
    await sendDue(dispatcherFor(workspace));
    expect(quiet.received).toHaveLength(1);
    expect(busy.received).toHaveLength(4);
  });

  async function backlogWithoutMatches(batches: number) {
    const workspace = await setUpWorkspace();
    const behind = await startReceiver();
    const hook = await subscribe(workspace, behind.url, ["actor.created"]);
    await workspace.pool.query(
      `WITH head AS (
         UPDATE event_log_head SET last_seq = last_seq + $1::integer RETURNING last_seq
       ), subjects AS (
         SELECT uuidv7() AS id, last_seq - n AS seq FROM head, generate_series(0, $1::integer - 1) n
       )
       INSERT INTO event (seq, type, actor_id, actor_kind, subject_type, subject_id, data)
       SELECT subjects.seq, 'webhook.disabled', actor.id, actor.kind, 'webhook', subjects.id,
         jsonb_build_object('object', jsonb_build_object('id', subjects.id, 'ownerId', actor.id, 'disabledReason', 'paused'))
       FROM subjects, actor WHERE actor.kind = 'system'`,
      [batches * 500],
    );
    return { workspace, behind, hook };
  }

  test("the running dispatcher reads a backlog without matches to its end before it waits for the next poll", async () => {
    const { workspace, behind } = await backlogWithoutMatches(3);
    await addUser(workspace, "mia");
    using poll = holdDispatcherPoll();
    const stop = await startDispatcher(
      workspace.pool,
      dispatcherFor(workspace),
    );
    try {
      await poll.waiting;
      const { rows } = await workspace.pool.query(
        `SELECT fanout_seq = (SELECT max(seq) FROM event) AS "atTheEnd" FROM webhook_subscription`,
      );
      expect(rows).toEqual([{ atTheEnd: true }]);
      await behind.waitFor(1);
      expect(behind.received).toHaveLength(1);
    } finally {
      await stop();
    }
  });

  test("a webhook with a long backlog without matches does not hold back another webhook's delivery", async () => {
    const { workspace, behind, hook } = await backlogWithoutMatches(4);
    const current = await startReceiver();
    await subscribe(workspace, current.url);
    await appendEvents(workspace, 1);
    const deps = dispatcherFor(workspace);
    expect(await dispatchOnce(deps)).toBe(true);
    expect(current.received).toHaveLength(1);
    const { rows } = await workspace.pool.query(
      `SELECT (SELECT max(seq) FROM event) - fanout_seq > 500 AS "stillBehind"
       FROM webhook_subscription WHERE id = $1`,
      [hook.id],
    );
    expect(rows).toEqual([{ stillBehind: true }]);
    while (await dispatchOnce(deps)) {
      expect(behind.received).toEqual([]);
    }
    expect(await fanOut(deps.db)).toEqual({ queued: 0, more: false });
  });

  test("a slow webhook has one batch of its backlog queued while another webhook reads its own to the end", async () => {
    const { workspace, hook } = await backlogWithoutMatches(1);
    const slow = await subscribe(workspace, (await startReceiver()).url);
    await appendEvents(workspace, 4 * 500);
    const deps = dispatcherFor(workspace);
    const sendsNothingYet = async () => 0;
    while (await dispatchOnce(deps, sendsNothingYet));
    const { rows } = await workspace.pool.query(
      `SELECT s.id, s.fanout_seq = (SELECT max(seq) FROM event) AS "atTheEnd",
         (SELECT count(*)::integer FROM webhook_delivery WHERE subscription_id = s.id) AS queued
       FROM webhook_subscription s ORDER BY s.id`,
    );
    expect(rows).toEqual([
      { id: hook.id, atTheEnd: true, queued: 0 },
      { id: slow.id, atTheEnd: false, queued: 500 },
    ]);
    await workspace.pool.query(
      "UPDATE webhook_delivery SET state = 'succeeded'",
    );
    expect(await fanOut(deps.db)).toEqual({ queued: 500, more: true });
  });

  test("an empty PATCH returns the subscription unchanged", async () => {
    const workspace = await setUpWorkspace();
    const hook = await subscribe(workspace, (await startReceiver()).url);
    const sent = await send(
      workspace.app,
      "PATCH",
      `/api/v1/webhooks/${hook.id}`,
      {
        as: workspace.admin,
        body: {},
      },
    );
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ id: hook.id, url: hook.url });
  });

  test.each([
    { elapsed: "23 hours", signatures: 2 },
    { elapsed: "25 hours", signatures: 1 },
  ])(
    "$elapsed after a rotation, the number of signatures on a delivery is $signatures",
    async ({ elapsed, signatures }) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      const hook = await subscribe(workspace, receiver.url);
      const rotated = await rotate(workspace, hook.id);
      await workspace.pool.query(
        "UPDATE webhook_subscription SET secret_rotated_at = now() - $1::interval",
        [elapsed],
      );
      await addUser(workspace, "mia");
      await dispatchOnce(dispatcherFor(workspace));
      const [delivery] = await receiver.waitFor(1);
      expect(signatureCount(delivery)).toBe(signatures);
      expect(verifies(rotated.secret, delivery)).toBe(true);
      expect(verifies(hook.secret, delivery)).toBe(signatures === 2);
    },
  );

  test.each([
    ["sealed under a lost key", sealedUnderLostKey],
    ["truncated", truncated],
  ])(
    "one rotation replaces a signing secret that is %s: it is not kept as the previous secret, and the next delivery verifies with the new secret",
    async (_state, unreadable) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      const hook = await subscribe(workspace, receiver.url);
      await workspace.pool.query(
        "UPDATE webhook_subscription SET signing_secret = $1, previous_secret = $1, secret_rotated_at = now()",
        [unreadable],
      );
      const rotated = await rotate(workspace, hook.id);
      expect(await previousSecret(workspace)).toBeNull();
      await addUser(workspace, "mia");
      await dispatchOnce(dispatcherFor(workspace));
      const [delivery] = await receiver.waitFor(1);
      expect(signatureCount(delivery)).toBe(1);
      expect(verifies(rotated.secret, delivery)).toBe(true);
      expect(await onlyDelivery(workspace)).toMatchObject([
        { state: "succeeded", attempt: 1, disabled_reason: null },
      ]);
    },
  );

  test("a rotation that waits for another one keeps the secret that the other one saved as the previous secret", async () => {
    const workspace = await setUpWorkspace();
    const hook = await subscribe(workspace, (await startReceiver()).url);
    await workspace.pool.query(
      "UPDATE webhook_subscription SET signing_secret = $1",
      [sealedUnderLostKey],
    );
    const saved = seal(secretKey, hook.secret);
    const other = await heldTransaction(workspace);
    await other.query("UPDATE webhook_subscription SET signing_secret = $1", [
      saved,
    ]);
    const rotating = rotate(workspace, hook.id);
    settledBeforeTeardown(rotating);
    await untilWaitingOnALock(workspace, {
      waiters: [rotating],
      blockedBy: other.pid,
    });
    await other.end("COMMIT");
    await rotating;
    expect(await previousSecret(workspace)).toEqual(saved);
  });

  test("an unreadable current secret fails the attempt even when the previous secret is readable", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    await send(
      workspace.app,
      "POST",
      `/api/v1/webhooks/${hook.id}/rotate-secret`,
      {
        as: workspace.admin,
      },
    );
    const lostKey = parseSecretKey(randomBytes(32).toString("base64"));
    if (lostKey === null) throw new Error("the lost key did not parse");
    await workspace.pool.query(
      "UPDATE webhook_subscription SET signing_secret = $1 WHERE id = $2",
      [seal(lostKey, "whsec_unreadable"), hook.id],
    );
    const previous = await workspace.pool.query(
      "SELECT previous_secret FROM webhook_subscription WHERE id = $1",
      [hook.id],
    );
    expect(open(secretKey, previous.rows[0].previous_secret)).toBe(hook.secret);
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toHaveLength(0);
    const { rows } = await workspace.pool.query(
      "SELECT state, attempt, last_status, last_error FROM webhook_delivery WHERE subscription_id = $1",
      [hook.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      state: "pending",
      attempt: 1,
      last_status: null,
      last_error:
        "The signing secret does not open with RESOLAY_SECRET_KEY. Restore the key it was saved with, or rotate the signing secret.",
    });
  });

  test("a custom header sealed under another key fails the attempt with an error that says how to fix it", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    const lostKey = parseSecretKey(randomBytes(32).toString("base64"));
    if (lostKey === null) throw new Error("the lost key did not parse");
    await workspace.pool.query(
      "UPDATE webhook_subscription SET custom_headers = $1 WHERE id = $2",
      [
        JSON.stringify([
          {
            name: "Authorization",
            sealedValue: seal(lostKey, "Bearer unreadable").toString("base64"),
          },
        ]),
        hook.id,
      ],
    );
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toHaveLength(0);
    const { rows } = await workspace.pool.query(
      "SELECT state, attempt, last_status, last_error FROM webhook_delivery WHERE subscription_id = $1",
      [hook.id],
    );
    expect(rows).toEqual([
      {
        state: "pending",
        attempt: 1,
        last_status: null,
        last_error:
          "A custom header does not open with RESOLAY_SECRET_KEY. Restore the key it was saved with, or enter the custom headers again.",
      },
    ]);
  });

  test.each([
    ["signing_secret", "sealed under another key", sealedUnderLostKey],
    ["signing_secret", "truncated", truncated],
    ["custom_headers", "sealed under another key", sealedUnderLostKey],
    ["custom_headers", "truncated", truncated],
  ] as const)(
    "%s %s disables the subscription at the last attempt with an error that says how to fix it",
    async (column, _state, sealed) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      await subscribe(workspace, receiver.url);
      const inHeaders = column === "custom_headers";
      await queueLastAttempt(
        workspace,
        column,
        inHeaders ? storedHeader(sealed) : sealed,
      );
      expect(await sendDue(dispatcherFor(workspace))).toBe(1);
      expect(receiver.received).toHaveLength(0);
      expect(await onlyDelivery(workspace)).toEqual([
        {
          state: "dead",
          attempt: maxAttempts,
          last_error: inHeaders ? unreadableHeaderError : unreadableSecretError,
          disabled_reason: "failing",
        },
      ]);
    },
  );

  test.each([
    {
      repair: "a new URL without the unreadable header",
      column: "custom_headers",
      unreadable: storedHeader(sealedUnderLostKey),
      change: "url = url || '/moved', custom_headers = $1",
      value: "[]",
    },
    {
      repair: "the header entered again for the same URL",
      column: "custom_headers",
      unreadable: storedHeader(sealedUnderLostKey),
      change: "custom_headers = $1",
      value: storedHeader(seal(secretKey, "Bearer readable")),
    },
    {
      repair: "a rotated signing secret",
      column: "signing_secret",
      unreadable: sealedUnderLostKey,
      change: "signing_secret = $1",
      value: seal(secretKey, `whsec_${randomBytes(32).toString("base64")}`),
    },
  ] as const)(
    "$repair, saved while the last attempt fails, keeps the subscription on and the delivery is sent",
    async ({ column, unreadable, change, value }) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      await subscribe(workspace, receiver.url);
      await queueLastAttempt(workspace, column, unreadable);
      const repairing = await heldTransaction(workspace);
      await repairing.query(`UPDATE webhook_subscription SET ${change}`, [
        value,
      ]);
      const deps = dispatcherFor(workspace);
      const sending = sendDue(deps);
      settledBeforeTeardown(sending);
      await untilWaitingOnALock(workspace, {
        waiters: [sending],
        blockedBy: repairing.pid,
      });
      await repairing.end("COMMIT");
      expect(await sending).toBe(1);
      expect(await onlyDelivery(workspace)).toMatchObject([
        { state: "pending", attempt: maxAttempts - 1, disabled_reason: null },
      ]);
      await workspace.pool.query(
        "UPDATE webhook_delivery SET next_attempt_at = now()",
      );
      expect(await sendDue(deps)).toBe(1);
      expect(receiver.received).toHaveLength(1);
      expect(await onlyDelivery(workspace)).toMatchObject([
        { state: "succeeded", attempt: maxAttempts, disabled_reason: null },
      ]);
    },
  );

  test.each([
    ["sealed under a lost key", sealedUnderLostKey],
    ["truncated", truncated],
  ])(
    "a stored previous secret that is %s is left out of the signatures, and the delivery verifies with the current secret",
    async (_state, unreadable) => {
      const workspace = await setUpWorkspace();
      const receiver = await startReceiver();
      const hook = await subscribe(workspace, receiver.url);
      await workspace.pool.query(
        "UPDATE webhook_subscription SET previous_secret = $1, secret_rotated_at = now()",
        [unreadable],
      );
      await addUser(workspace, "mia");
      await dispatchOnce(dispatcherFor(workspace));
      const [delivery] = await receiver.waitFor(1);
      expect(signatureCount(delivery)).toBe(1);
      expect(verifies(hook.secret, delivery)).toBe(true);
      expect(await onlyDelivery(workspace)).toMatchObject([
        { state: "succeeded", attempt: 1, disabled_reason: null },
      ]);
    },
  );

  test("a huge Retry-After is capped and the attempt still counts", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    receiver.respondWith([
      { status: 429, headers: { "retry-after": "99999999999999" } },
    ]);
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    const { rows } = await workspace.pool.query(
      "SELECT attempt, next_attempt_at < now() + interval '25 hours' AS capped FROM webhook_delivery WHERE subscription_id = $1",
      [hook.id],
    );
    expect(rows).toEqual([{ attempt: 1, capped: true }]);
  });

  test("replay of a pruned range answers 410, and members cannot touch webhooks", async () => {
    const workspace = await setUpWorkspace();
    const hook = await subscribe(workspace, (await startReceiver()).url);
    await appendEvents(workspace, 3);
    await workspace.pool.query("DELETE FROM event WHERE seq <= 2");
    const replay = await send(
      workspace.app,
      "POST",
      `/api/v1/webhooks/${hook.id}/replay`,
      {
        as: workspace.admin,
        body: { fromSeq: 1 },
      },
    );
    expect(replay.status).toBe(410);
    const mia = await addUser(workspace, "mia");
    for (const [method, path, body] of [
      ["GET", `/api/v1/webhooks/${hook.id}/deliveries`, undefined],
      ["POST", `/api/v1/webhooks/${hook.id}/replay`, { fromSeq: 3 }],
      ["POST", `/api/v1/webhooks/${hook.id}/rotate-secret`, undefined],
    ] as const) {
      const sent = await send(workspace.app, method, path, {
        as: mia.credentials,
        body,
      });
      expect(sent.status).toBe(404);
    }
  });

  test("pruning removes events older than the retention period, and pulling them answers 410", async () => {
    const workspace = await setUpWorkspace();
    await appendEvents(workspace, 3);
    await workspace.pool.query(
      "UPDATE event SET occurred_at = now() - interval '91 days' WHERE seq <= 3",
    );
    await pruneExpired(database(workspace.pool));
    const { rows } = await workspace.pool.query(
      "SELECT min(seq)::int AS oldest FROM event",
    );
    expect(rows[0].oldest).toBe(4);
    const pulled = await send(workspace.app, "GET", "/api/v1/events?after=0", {
      as: workspace.admin,
    });
    expect(pulled.status).toBe(410);
  });
});

describe("deliveries in flight", () => {
  function heldReplies(count: number) {
    const gate = Promise.withResolvers<void>();
    const replies = Array.from({ length: count }, () => ({
      status: 204,
      beforeReplying: () => gate.promise,
    }));
    return { replies, release: gate.resolve };
  }

  async function oneSlowAndOneQuietWebhook() {
    const workspace = await setUpWorkspace();
    const slow = await startReceiver();
    const quiet = await startReceiver();
    const held = heldReplies(maxInFlightPerReceiver);
    slow.respondWith(held.replies);
    const hook = await subscribe(workspace, slow.url);
    await subscribe(workspace, quiet.url);
    return { workspace, slow, quiet, held, hook };
  }

  async function startFannedOut(
    workspace: Workspace,
    inFlight: InFlight,
  ): Promise<Promise<void>[]> {
    const deps = dispatcherFor(workspace);
    const sends: Promise<void>[] = [];
    await fanOut(deps.db);
    await startDue(deps, inFlight, (sent) => sends.push(sent));
    return sends;
  }

  async function takePlaces(taken: number) {
    const workspace = await setUpWorkspace();
    const busy = await startReceiver();
    const held = heldReplies(taken);
    busy.respondWith(held.replies);
    const partly = taken % maxInFlightPerReceiver;
    for (
      let places = partly;
      places < taken;
      places += maxInFlightPerReceiver
    ) {
      await subscribe(workspace, busy.url);
    }
    if (partly > 0) {
      await appendEvents(workspace, maxInFlightPerReceiver - partly);
      await subscribe(workspace, busy.url);
    }
    await appendEvents(workspace, partly || maxInFlightPerReceiver);
    const inFlight: InFlight = new Map();
    const sends = await startFannedOut(workspace, inFlight);
    expect(sends).toHaveLength(taken);
    const quiet = await startReceiver();
    const hook = await subscribe(workspace, quiet.url);
    return { workspace, inFlight, sends, held, quiet, hook };
  }

  test("the running dispatcher delivers a later event while an earlier delivery waits for its receiver", async () => {
    const { workspace, slow, quiet, held } = await oneSlowAndOneQuietWebhook();
    const stop = await startDispatcher(
      workspace.pool,
      dispatcherFor(workspace),
    );
    onTestFinished(async () => {
      held.release();
      await stop();
    });
    await appendEvents(workspace, 1);
    await slow.waitFor(1);
    await appendEvents(workspace, 1);
    await quiet.waitFor(2);
    expect(quiet.received).toHaveLength(2);
  });

  test("a webhook gets its next deliveries after the ones in flight finish", async () => {
    const { workspace, slow, quiet, held } = await oneSlowAndOneQuietWebhook();
    const inFlight: InFlight = new Map();
    await appendEvents(workspace, 1);
    const first = await startFannedOut(workspace, inFlight);
    expect(first).toHaveLength(2);
    await vi.waitFor(() => expect(inFlight.size).toBe(1));
    await appendEvents(workspace, 1);
    const second = await startFannedOut(workspace, inFlight);
    expect(second).toHaveLength(1);
    await Promise.all(second);
    expect(quiet.received).toHaveLength(2);
    expect(slow.requestsStarted).toBe(1);
    held.release();
    await Promise.all(first);
    const third = await startFannedOut(workspace, inFlight);
    expect(third).toHaveLength(1);
    await Promise.all(third);
    expect(inFlight.size).toBe(0);
    const [earlier, later] = slow.received;
    expect(later?.headers["resolay-prev-seq"]).toBe(
      earlier?.headers["resolay-event-seq"],
    );
  });

  test("a webhook paused while its requests are on their way gets their replies recorded and no further delivery", async () => {
    const { workspace, slow, held, hook } = await oneSlowAndOneQuietWebhook();
    const inFlight: InFlight = new Map();
    await appendEvents(workspace, maxInFlightPerReceiver + 1);
    const first = await startFannedOut(workspace, inFlight);
    await vi.waitFor(() =>
      expect(slow.requestsStarted).toBe(maxInFlightPerReceiver),
    );
    await send(workspace.app, "PATCH", `/api/v1/webhooks/${hook.id}`, {
      as: workspace.admin,
      body: { disabledReason: "paused" },
    });
    held.release();
    await Promise.all(first);
    expect(slow.received).toHaveLength(maxInFlightPerReceiver);
    await Promise.all(await startFannedOut(workspace, inFlight));
    expect(slow.received).toHaveLength(maxInFlightPerReceiver);
  });

  test("a queue with every place taken starts no further delivery until one finishes", async () => {
    const { workspace, inFlight, sends, held, quiet } =
      await takePlaces(maxInFlightPerQueue);
    await appendEvents(workspace, 1);
    expect(await startFannedOut(workspace, inFlight)).toHaveLength(0);
    held.release();
    await Promise.all(sends);
    await Promise.all(await startFannedOut(workspace, inFlight));
    expect(quiet.received).toHaveLength(1);
  }, 30_000);

  test("with one place free a webhook gets its earliest due delivery, also when a later one has been due for longer", async () => {
    const { workspace, inFlight, sends, held, quiet, hook } = await takePlaces(
      maxInFlightPerQueue - 1,
    );
    await appendEvents(workspace, 2);
    await fanOut(database(workspace.pool));
    await workspace.pool.query(
      `UPDATE webhook_delivery SET next_attempt_at = now() - interval '1 hour'
       WHERE subscription_id = $1 AND event_seq =
         (SELECT max(event_seq) FROM webhook_delivery WHERE subscription_id = $1)`,
      [hook.id],
    );
    const next = await startFannedOut(workspace, inFlight);
    expect(next).toHaveLength(1);
    await Promise.all(next);
    const { rows } = await workspace.pool.query(
      "SELECT state FROM webhook_delivery WHERE subscription_id = $1 ORDER BY event_seq",
      [hook.id],
    );
    expect(rows).toEqual([{ state: "succeeded" }, { state: "pending" }]);
    expect(quiet.received).toHaveLength(1);
    held.release();
    await Promise.all(sends);
  }, 30_000);

  test("a claim that fails is reported after the other claims have started their deliveries", async () => {
    const { workspace, held } = await oneSlowAndOneQuietWebhook();
    onTestFinished(() => held.release());
    await appendEvents(workspace, 1);
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    await workspace.pool.query("ALTER TABLE chat_ping RENAME TO renamed_away");
    const claimFailed = Promise.withResolvers<void>();
    const db = new Proxy(deps.db, {
      get: (target, key) =>
        key === "transaction"
          ? (work: Parameters<typeof target.transaction>[0]) => {
              const result = target.transaction(work);
              result.catch(() => claimFailed.resolve());
              return result;
            }
          : Reflect.get(target, key),
    });
    const sends: Promise<void>[] = [];
    const startedWhenReported = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(sql`LOCK TABLE webhook_delivery IN ACCESS EXCLUSIVE MODE`),
      beforeCommit: () => claimFailed.promise,
      request: () =>
        startDue({ ...deps, db }, new Map(), (sent) => sends.push(sent)).then(
          () => null,
          () => sends.length,
        ),
    });
    expect(startedWhenReported).toBe(2);
    held.release();
    await Promise.all(sends);
  });

  test("a dispatcher that is asked to stop claims nothing more", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    await subscribe(workspace, receiver.url);
    await appendEvents(workspace, 1);
    let stop: (() => Promise<void>) | undefined;
    let stopped: Promise<void> | undefined;
    stop = await startDispatcher(workspace.pool, {
      ...dispatcherFor(workspace),
      get email() {
        stopped ??= stop?.();
        return null;
      },
    });
    await vi.waitFor(() => expect(stopped).toBeDefined());
    await stopped;
    expect(receiver.requestsStarted).toBe(0);
    const { rows } = await workspace.pool.query(
      "SELECT count(*)::integer AS due FROM webhook_delivery WHERE state = 'pending' AND next_attempt_at <= now()",
    );
    expect(rows).toEqual([{ due: 1 }]);
  });

  test("stopping the dispatcher waits until the delivery in flight is recorded", async () => {
    const { workspace, slow, held, hook } = await oneSlowAndOneQuietWebhook();
    const loopEnded = Promise.withResolvers<void>();
    const pool: pg.Pool = Object.assign(Object.create(workspace.pool), {
      connect: async () => {
        const listener = await workspace.pool.connect();
        const release = listener.release.bind(listener);
        listener.release = (error) => {
          release(error);
          loopEnded.resolve();
        };
        return listener;
      },
    });
    const stop = await startDispatcher(pool, dispatcherFor(workspace));
    await appendEvents(workspace, 1);
    await slow.waitFor(1);
    const stopped = stop();
    await loopEnded.promise;
    held.release();
    await stopped;
    const { rows } = await workspace.pool.query(
      "SELECT state FROM webhook_delivery WHERE subscription_id = $1",
      [hook.id],
    );
    expect(rows).toEqual([{ state: "succeeded" }]);
  });
});

describe("the secret box", () => {
  test("only authentication errors are classified as secret authentication failures", () => {
    const otherKey = parseSecretKey(randomBytes(32).toString("base64"));
    if (otherKey === null) throw new Error("the key did not parse");
    let failure: unknown;
    try {
      open(otherKey, seal(secretKey, "secret"));
    } catch (error) {
      failure = error;
    }
    expect(isSecretAuthenticationFailure(failure)).toBe(true);
    expect(isSecretAuthenticationFailure(new Error("unrelated"))).toBe(false);
    expect(
      isSecretAuthenticationFailure(
        "Unsupported state or unable to authenticate data",
      ),
    ).toBe(false);
  });

  test("a sealed secret opens with its key, and a truncated tag is refused", () => {
    const sealed = seal(secretKey, "whsec_example");
    expect(open(secretKey, sealed)).toBe("whsec_example");
    const truncated = Buffer.concat([
      sealed.subarray(0, 12),
      sealed.subarray(12, 16),
      sealed.subarray(28),
    ]);
    expect(() => open(secretKey, truncated)).toThrow();
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 1;
    expect(() => open(secretKey, tampered)).toThrow();
    expect(randomBytes).toBeTypeOf("function");
  });
});
