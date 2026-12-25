import { randomUUID } from "node:crypto";
import { WebhookWithSecret } from "@resolay/schema";
import { Webhook } from "standardwebhooks";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { dispatcherFor, type Sent, send } from "./client.ts";
import { addAgent, setUpWorkspace, type Workspace } from "./fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { startReceiver } from "./receiver.ts";

type Header = { name: string; value: string };
type Save = (body: {
  url?: string;
  customHeaders?: readonly Header[];
}) => Promise<Sent>;

function workspaceWebhook(workspace: Workspace): Save {
  let path: string | null = null;
  return async (body) => {
    if (path) {
      return send(workspace.app, "PATCH", path, { as: workspace.admin, body });
    }
    const sent = await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: { resource: "workspace", ...body },
    });
    path = `/api/v1/webhooks/${WebhookWithSecret.parse(sent.body).id}`;
    return sent;
  };
}

async function agentWebhook(workspace: Workspace): Promise<Save> {
  const agent = await addAgent(workspace, "coder");
  return (body) =>
    send(workspace.app, "PUT", `/api/v1/agents/${agent.id}/webhook`, {
      as: workspace.admin,
      body,
    });
}

const kinds = [
  ["a workspace webhook", workspaceWebhook],
  ["an agent's webhook", agentWebhook],
] as const;

const secretHeader = (name = "Authorization") => ({
  name,
  value: `Bearer ${randomUUID()}`,
});

function request(workspace: Workspace, method: string, path: string) {
  return send(workspace.app, method, `/api/v1/webhooks${path}`, {
    as: workspace.admin,
  });
}

async function pingAndDispatch(workspace: Workspace, id: string) {
  expect((await request(workspace, "POST", `/${id}/ping`)).status).toBe(202);
  await workspace.pool.query(
    "UPDATE webhook_delivery SET next_attempt_at = now()",
  );
  await dispatchOnce(dispatcherFor(workspace));
}

async function expectHeadersGoneAfterMove(
  workspace: Workspace,
  create: (body: { url: string; customHeaders: Header[] }) => Promise<string>,
  move: (id: string, url: string) => Promise<Sent>,
) {
  const before = await startReceiver();
  const after = await startReceiver();
  const header = secretHeader();
  const id = await create({ url: before.url, customHeaders: [header] });
  before.respondWith([{ status: 500 }]);
  await pingAndDispatch(workspace, id);
  expect(before.received[0]?.headers.authorization).toBe(header.value);

  const moved = await move(id, after.url);
  expect(moved.body).toMatchObject({ url: after.url, customHeaders: [] });
  await pingAndDispatch(workspace, id);
  expect(
    after.received
      .map(({ headers }) => headers["resolay-delivery-attempt"])
      .sort(),
  ).toEqual(["1", "2"]);
  for (const { headers } of after.received) {
    expect(headers).not.toHaveProperty("authorization");
  }
}

async function databaseText({ pool }: Workspace): Promise<string> {
  const { rows } = await pool.query<{ text: string }>(
    `SELECT query_to_xml(format('SELECT * FROM %I.%I', schemaname, tablename), true, false, '')::text AS text
     FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`,
  );
  return rows.map(({ text }) => text).join("\n");
}

describe.each(kinds)("custom headers of %s", (_kind, webhookOf) => {
  test("arrive with every delivery, next to the server's own headers and a valid signature", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const save = await webhookOf(workspace);
    const authorization = secretHeader();
    const cookie = secretHeader("Cookie");
    const proto = secretHeader("__proto__");
    const headers = [authorization, cookie, proto];
    const created = await save({ url: receiver.url, customHeaders: headers });
    expect(created.status).toBe(201);
    const { id, secret, customHeaders } = WebhookWithSecret.parse(created.body);
    expect(customHeaders).toEqual(headers.map(({ name }) => ({ name })));

    await pingAndDispatch(workspace, id);
    const [delivery] = receiver.received;
    if (!delivery) throw new Error("Nothing arrived");
    expect(delivery.headers).toMatchObject({
      authorization: authorization.value,
      cookie: cookie.value,
      "content-type": "application/json",
      "resolay-event-type": "webhook.ping",
    });
    const { rawHeaders } = delivery;
    expect(rawHeaders[rawHeaders.indexOf(proto.name) + 1]).toBe(proto.value);
    const { "webhook-id": eventId, ...signed } = delivery.headers;
    expect(
      new Webhook(secret).verify(delivery.body, {
        "webhook-id": String(eventId),
        "webhook-timestamp": String(signed["webhook-timestamp"]),
        "webhook-signature": String(signed["webhook-signature"]),
      }),
    ).toMatchObject({ type: "webhook.ping" });
  });

  test("stay out of the database, every response and stderr, also when a save is refused or a delivery fails", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    onTestFinished(() => stderr.mockRestore());
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const save = await webhookOf(workspace);
    const header = secretHeader();
    const customHeaders = [header];
    const created = await save({ url: receiver.url, customHeaders });
    const { id } = WebhookWithSecret.parse(created.body);
    const stored = await databaseText(workspace);
    const repeated = await save({
      url: receiver.url,
      customHeaders: [header, { ...header, name: "authorization" }],
    });
    expect(repeated).toMatchObject({
      status: 400,
      body: { errors: [{ pointer: "/customHeaders/1/name" }] },
    });
    const responses = [
      created,
      repeated,
      await save({ url: "http://10.0.0.1/hook", customHeaders }),
      await save({ customHeaders }),
      await request(workspace, "GET", ""),
      await request(workspace, "GET", `/${id}`),
      await request(workspace, "POST", `/${id}/rotate-secret`),
    ];
    expect(responses.map(({ status }) => status)).toEqual([
      201, 400, 422, 400, 200, 200, 200,
    ]);

    receiver.respondWith([{ status: 500, body: header.value }]);
    await pingAndDispatch(workspace, id);
    expect(receiver.received[0]?.headers.authorization).toBe(header.value);
    await workspace.pool.query(
      `UPDATE webhook_subscription SET custom_headers = jsonb_set(custom_headers, '{0,sealedValue}', '"${"A".repeat(80)}"')`,
    );
    await pingAndDispatch(workspace, id);
    expect(receiver.received).toHaveLength(1);
    const deliveries = await request(workspace, "GET", `/${id}/deliveries`);
    expect(deliveries.body).toMatchObject({
      data: [
        { state: "pending", attempt: 1, lastError: expect.any(String) },
        { state: "pending", attempt: 2, lastError: expect.any(String) },
      ],
    });

    const seen = [
      ...[...responses, deliveries].map(({ text }) => text),
      stored,
      await databaseText(workspace),
      stderr.mock.calls.map(([chunk]) => String(chunk)).join(""),
    ].join("\n");
    expect(stored).toContain(receiver.url);
    const bytes = Buffer.from(header.value);
    for (const encoding of ["utf8", "base64", "hex"] as const) {
      expect(seen).not.toContain(bytes.toString(encoding));
    }
  });

  test("are not sent to a changed URL, neither with a new delivery nor with a retry", async () => {
    const workspace = await setUpWorkspace();
    const save = await webhookOf(workspace);
    await expectHeadersGoneAfterMove(
      workspace,
      async (body) => WebhookWithSecret.parse((await save(body)).body).id,
      (_id, url) => save({ url }),
    );
  });

  test("stay with the same URL, are replaced by a new list and removed by an empty one", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const save = await webhookOf(workspace);
    const { url } = receiver;
    const old = secretHeader();
    const next = secretHeader("X-Gateway-Key");
    const created = await save({ url, customHeaders: [old] });
    const { id } = WebhookWithSecret.parse(created.body);
    for (const [change, authorization, gatewayKey] of [
      [{}, old.value, undefined],
      [{ customHeaders: [next] }, undefined, next.value],
      [{ customHeaders: [] }, undefined, undefined],
    ] as const) {
      const saved = await save({ url, ...change });
      expect(saved.status).toBe(200);
      await pingAndDispatch(workspace, id);
      const headers = receiver.received.at(-1)?.headers;
      expect(headers?.authorization).toBe(authorization);
      expect(headers?.["x-gateway-key"]).toBe(gatewayKey);
    }
  });

  test("are removed by a save that waited on a lock, because it compares its URL with the committed one", async () => {
    const workspace = await setUpWorkspace();
    const save = await webhookOf(workspace);
    const oldUrl = "http://127.0.0.1/old";
    await save({ url: oldUrl, customHeaders: [secretHeader()] });
    const mover = await heldTransaction(workspace);
    await mover.query(
      "UPDATE webhook_subscription SET url = 'http://127.0.0.1/new'",
    );
    const saving = save({ url: oldUrl });
    settledBeforeTeardown(saving);
    await untilWaitingOnALock(workspace, {
      waiters: [saving],
      blockedBy: mover.pid,
    });
    await mover.end("COMMIT");
    expect((await saving).body).toMatchObject({
      url: oldUrl,
      customHeaders: [],
    });
  });
});

test("custom headers of an older webhook are not sent to a changed URL, neither with a new delivery nor with a retry", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  await expectHeadersGoneAfterMove(
    workspace,
    async (body) => {
      const { id, resource } = await addOlderWebhook(workspace, admin, body);
      expect(resource).toBe("legacy");
      return id;
    },
    (id, url) =>
      send(app, "PATCH", `/api/v1/webhooks/${id}`, {
        as: admin,
        body: { url },
      }),
  );
});

test("a PATCH without url and customHeaders keeps the headers, and one that sets customHeaders without url is refused", async () => {
  const workspace = await setUpWorkspace();
  const save = workspaceWebhook(workspace);
  const created = await save({
    url: "http://127.0.0.1/hook",
    customHeaders: [secretHeader()],
  });
  const { id } = WebhookWithSecret.parse(created.body);
  const renamed = await send(workspace.app, "PATCH", `/api/v1/webhooks/${id}`, {
    as: workspace.admin,
    body: { description: "Renamed" },
  });
  expect(renamed.body).toMatchObject({
    description: "Renamed",
    customHeaders: [{ name: "Authorization" }],
  });
  for (const customHeaders of [[], [secretHeader("X-Other")]]) {
    expect(await save({ customHeaders })).toMatchObject({
      status: 400,
      body: { errors: [{ pointer: "/url" }] },
    });
  }
  expect((await request(workspace, "GET", `/${id}`)).body).toMatchObject({
    customHeaders: [{ name: "Authorization" }],
  });
});
