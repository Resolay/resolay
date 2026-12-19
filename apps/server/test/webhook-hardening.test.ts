import { randomBytes, randomUUID } from "node:crypto";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { WebhookWithSecret } from "@resolay/schema";
import { Webhook } from "standardwebhooks";
import { afterAll, describe, expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import {
  dispatchOnce,
  fanOut,
  pruneExpired,
  sendDue,
} from "../src/events/dispatcher.ts";
import { httpPost } from "../src/events/http-post.ts";
import {
  newEvent,
  systemActor,
  transactWithEvents,
} from "../src/events/log.ts";
import {
  isSecretAuthenticationFailure,
  open,
  parseSecretKey,
  seal,
} from "../src/secret-box.ts";
import { dispatcherFor, loopbackAllowed, secretKey, send } from "./client.ts";
import { addUser, setUpWorkspace, type Workspace } from "./fixtures.ts";
import { startReceiver } from "./receiver.ts";

async function subscribe(
  workspace: Workspace,
  url: string,
  as = workspace.admin,
): Promise<WebhookWithSecret> {
  const sent = await send(workspace.app, "POST", "/api/v1/webhooks", {
    as,
    body: { url },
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

const sockets: Socket[] = [];
afterAll(() => {
  for (const socket of sockets) socket.destroy();
});

describe("webhook hardening", () => {
  test("a deactivated owner's subscriptions receive nothing, queued deliveries included", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    const receiver = await startReceiver();
    await subscribe(workspace, receiver.url, ada.credentials);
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
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 20\r\n\r\nhalf");
      setTimeout(() => socket.destroy(), 20);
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

  test("the previous secret stops signing 24 hours after a rotation", async () => {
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
    await workspace.pool.query(
      "UPDATE webhook_subscription SET secret_rotated_at = now() - interval '25 hours'",
    );
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    const [delivery] = await receiver.waitFor(1);
    expect(
      String(delivery?.headers["webhook-signature"]).split(" "),
    ).toHaveLength(1);
  });

  test("after a rotation, a previous secret sealed under another key is left out: the delivery succeeds with the current secret's signature alone and the stored previous secret stays as it was", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const hook = await subscribe(workspace, receiver.url);
    const lostKey = parseSecretKey(randomBytes(32).toString("base64"));
    if (lostKey === null) throw new Error("the lost key did not parse");
    const sealedUnderLostKey = seal(lostKey, hook.secret);
    await workspace.pool.query(
      "UPDATE webhook_subscription SET signing_secret = $1 WHERE id = $2",
      [sealedUnderLostKey, hook.id],
    );
    const rotated = WebhookWithSecret.parse(
      (
        await send(
          workspace.app,
          "POST",
          `/api/v1/webhooks/${hook.id}/rotate-secret`,
          { as: workspace.admin },
        )
      ).body,
    );
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    const [delivery] = await receiver.waitFor(1);
    expect(
      String(delivery?.headers["webhook-signature"]).split(" "),
    ).toHaveLength(1);
    const headers = Object.fromEntries(
      Object.entries(delivery?.headers ?? {}).map(([name, value]) => [
        name,
        String(value),
      ]),
    );
    const body = delivery?.body ?? "";
    expect(() =>
      new Webhook(rotated.secret).verify(body, headers),
    ).not.toThrow();
    expect(() => new Webhook(hook.secret).verify(body, headers)).toThrow();
    const { rows } = await workspace.pool.query(
      "SELECT d.state, s.previous_secret FROM webhook_delivery d JOIN webhook_subscription s ON s.id = d.subscription_id WHERE s.id = $1",
      [hook.id],
    );
    expect(rows).toEqual([
      { state: "succeeded", previous_secret: sealedUnderLostKey },
    ]);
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
    });
    expect(rows[0].last_error).toContain("dispatcher:");
  });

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
      expect(sent.status).toBe(403);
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
