import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WebhookSubscription,
  type WebhookSubscription as WebhookSubscriptionType,
  WebhookWithSecret,
} from "@resolay/schema";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { describe, expect, test } from "vitest";
import { sealCustomHeaders } from "../src/events/custom-headers.ts";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { seal } from "../src/secret-box.ts";
import {
  type Credentials,
  dispatcherFor,
  type Sent,
  secretKey,
  send,
} from "./client.ts";
import {
  agentWebhookByPut,
  createWebhook,
  deliveriesOf,
  everythingReceivedBy,
  fakeValue,
  type HeaderInput,
  headerOf,
  leaked,
  makeDue,
  namesOf,
  patchWebhook,
  pingAndDispatch,
  putAgentWebhook,
  readWebhook,
  requestsAt,
  startRecordingReceiver,
  surfaces,
  verified,
  wholeRequest,
  workspaceWebhook,
} from "./custom-header-fixtures.ts";
import { createDatabase } from "./database.ts";
import {
  addAgent,
  addAgentCreatedBy,
  addUser,
  adminId,
  agentToken,
  personalToken,
  setUpWorkspace,
} from "./fixtures.ts";
import { person } from "./task-fixtures.ts";

function subscriptionOf(sent: Sent): WebhookSubscriptionType {
  return WebhookSubscription.parse(sent.body);
}

function accepted(sent: Sent, status = 200): WebhookSubscriptionType {
  expect(sent.status, sent.text).toBe(status);
  return subscriptionOf(sent);
}

describe("custom headers on delivery", () => {
  test.each(surfaces)(
    "$label: the headers set when the webhook is created, then the set that replaces them, arrive on deliveries with their exact values",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const receiver = await startRecordingReceiver();
      const onCreate: HeaderInput[] = [
        { name: "Authorization", value: `Bearer ${fakeValue("create")}` },
        {
          name: "X-Fake-Tenant",
          value: `fake tenant\twith  inner "spaces", \\ and !#$%&'()*+,-./:;<=>?@[]^_\`{|}~ ${randomUUID()}`,
        },
      ];
      const hook = await surface.create(workspace, receiver.url, onCreate);
      expect(subscriptionOf(hook.sent).customHeaders).toEqual(
        namesOf(onCreate),
      );
      await pingAndDispatch(workspace, hook.id);
      const [first] = requestsAt(receiver, 1);
      if (!first) throw new Error("The first delivery did not arrive");
      expect(headerOf(first, "authorization")).toEqual([onCreate[0]?.value]);
      expect(headerOf(first, "x-fake-tenant")).toEqual([onCreate[1]?.value]);
      expect(verified(hook.secret, first).type).toBe("webhook.ping");

      const replacement: HeaderInput[] = [
        { name: "x-fake-token", value: fakeValue("replace") },
      ];
      const changed = accepted(
        await surface.change(workspace, hook, receiver.url, {
          customHeaders: replacement,
        }),
      );
      expect(changed.customHeaders).toEqual(namesOf(replacement));
      await pingAndDispatch(workspace, hook.id);
      const [, second] = requestsAt(receiver, 2);
      if (!second) throw new Error("The second delivery did not arrive");
      expect(headerOf(second, "x-fake-token")).toEqual([replacement[0]?.value]);
      expect(headerOf(second, "authorization")).toEqual([]);
      expect(
        leaked(
          wholeRequest(second),
          onCreate.map(({ value }) => value),
        ),
      ).toEqual([]);
    },
  );

  test("a workspace webhook created without headers carries the ones a PATCH sets", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startRecordingReceiver();
    const hook = await workspaceWebhook.create(workspace, receiver.url);
    const set: HeaderInput[] = [
      { name: "X-Fake-Signature-Key", value: fakeValue("patch") },
    ];
    accepted(
      await patchWebhook(workspace, hook.id, {
        url: receiver.url,
        customHeaders: set,
      }),
    );
    await pingAndDispatch(workspace, hook.id);
    const [delivery] = requestsAt(receiver, 1);
    if (!delivery) throw new Error("The delivery did not arrive");
    expect(headerOf(delivery, "x-fake-signature-key")).toEqual([set[0]?.value]);
  });
});

describe("reads never return a header value", () => {
  test("every response of the webhook routes, the agent webhook routes, the deliveries list, the event log, the audit log and the activity feed holds the names and no value", {
    timeout: 30_000,
  }, async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const receiver = await startRecordingReceiver();
    const agentReceiver = await startRecordingReceiver();
    const values: string[] = [];
    const header = (name: string, label: string): HeaderInput => {
      const value = fakeValue(label);
      values.push(value);
      return { name, value };
    };
    const responses: { label: string; text: string }[] = [];
    const read = async (
      label: string,
      sending: Promise<Sent>,
      status: number,
    ): Promise<Sent> => {
      const sent = await sending;
      expect(sent.status, `${label}: ${sent.text}`).toBe(status);
      responses.push({ label, text: sent.text });
      return sent;
    };

    const onCreate = [
      header("Authorization", "create-auth"),
      header("X-Fake-Key", "create-key"),
    ];
    const created = WebhookWithSecret.parse(
      (
        await read(
          "POST /webhooks",
          createWebhook(workspace, {
            url: receiver.url,
            customHeaders: onCreate,
          }),
          201,
        )
      ).body,
    );
    expect(created.customHeaders).toEqual(namesOf(onCreate));
    const hookPath = `/api/v1/webhooks/${created.id}`;
    expect(
      subscriptionOf(
        await read(
          "GET /webhooks/{id}",
          send(app, "GET", hookPath, { as: admin }),
          200,
        ),
      ).customHeaders,
    ).toEqual(namesOf(onCreate));

    const onPatch = [header("X-Fake-Patched", "patch")];
    expect(
      subscriptionOf(
        await read(
          "PATCH customHeaders",
          patchWebhook(workspace, created.id, {
            url: receiver.url,
            customHeaders: onPatch,
          }),
          200,
        ),
      ).customHeaders,
    ).toEqual(namesOf(onPatch));
    expect(
      subscriptionOf(
        await read(
          "PATCH description",
          patchWebhook(workspace, created.id, { description: "renamed" }),
          200,
        ),
      ).customHeaders,
    ).toEqual(namesOf(onPatch));
    expect(
      WebhookWithSecret.parse(
        (
          await read(
            "POST /webhooks/{id}/rotate-secret",
            send(app, "POST", `${hookPath}/rotate-secret`, { as: admin }),
            200,
          )
        ).body,
      ).customHeaders,
    ).toEqual(namesOf(onPatch));

    const agent = await addAgent(workspace, "reader-agent");
    const agentPath = `/api/v1/agents/${agent.id}/webhook`;
    const onPut = [header("X-Fake-Agent", "put-create")];
    const agentHook = WebhookWithSecret.parse(
      (
        await read(
          "PUT agent webhook, creating",
          putAgentWebhook(workspace, agent.id, {
            url: agentReceiver.url,
            customHeaders: onPut,
          }),
          201,
        )
      ).body,
    );
    expect(agentHook.customHeaders).toEqual(namesOf(onPut));
    const onPutAgain = [header("X-Fake-Agent", "put-change")];
    expect(
      subscriptionOf(
        await read(
          "PUT agent webhook, changing",
          putAgentWebhook(workspace, agent.id, {
            url: agentReceiver.url,
            customHeaders: onPutAgain,
          }),
          200,
        ),
      ).customHeaders,
    ).toEqual(namesOf(onPutAgain));
    expect(
      subscriptionOf(
        await read(
          "GET agent webhook",
          send(app, "GET", agentPath, { as: admin }),
          200,
        ),
      ).customHeaders,
    ).toEqual(namesOf(onPutAgain));
    const onAgentPatch = [header("X-Fake-Agent-Patched", "agent-patch")];
    expect(
      subscriptionOf(
        await read(
          "PATCH agent webhook",
          patchWebhook(workspace, agentHook.id, {
            url: agentReceiver.url,
            customHeaders: onAgentPatch,
          }),
          200,
        ),
      ).customHeaders,
    ).toEqual(namesOf(onAgentPatch));
    const listed = await read(
      "GET /webhooks",
      send(app, "GET", "/api/v1/webhooks", { as: admin }),
      200,
    );
    expect(
      (listed.body as { data: unknown[] }).data
        .map((row) => WebhookSubscription.parse(row))
        .map(({ id, customHeaders }) => ({ id, customHeaders }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(
      [
        { id: created.id, customHeaders: namesOf(onPatch) },
        { id: agentHook.id, customHeaders: namesOf(onAgentPatch) },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );

    const echo = values.join(" ");
    for (const target of [receiver, agentReceiver]) {
      target.respondWith([
        { status: 500, body: echo, headers: { "x-echo": values[0] ?? "" } },
        { status: 204 },
        { status: 410, body: echo },
      ]);
    }
    await pingAndDispatch(workspace, created.id);
    await pingAndDispatch(workspace, agentHook.id);
    for (const id of [created.id, agentHook.id]) {
      const { text } = await deliveriesOf(workspace, id);
      responses.push({ label: `deliveries after a 500 of ${id}`, text });
    }
    await makeDue(workspace);
    await dispatchOnce(dispatcherFor(workspace));
    await pingAndDispatch(workspace, created.id);
    for (const id of [created.id, agentHook.id]) {
      const { text } = await deliveriesOf(workspace, id);
      responses.push({ label: `deliveries after success of ${id}`, text });
    }
    expect((await readWebhook(workspace, created.id)).disabledReason).toBe(
      "gone",
    );

    await read(
      "GET /events as an admin",
      send(app, "GET", "/api/v1/events?limit=500", { as: admin }),
      200,
    );
    await read(
      "GET /events as the agent",
      send(app, "GET", "/api/v1/events?limit=500", {
        as: await agentToken(workspace, agent),
      }),
      200,
    );
    await read(
      "GET /audit-entries",
      send(app, "GET", "/api/v1/audit-entries", { as: admin }),
      200,
    );
    await read(
      "GET /activity",
      send(app, "GET", "/api/v1/activity", { as: admin }),
      200,
    );

    expect(
      responses
        .map(({ label, text }) => ({ label, leaked: leaked(text, values) }))
        .filter((found) => found.leaked.length > 0),
    ).toEqual([]);
    expect(
      receiver.received.length + agentReceiver.received.length,
    ).toBeGreaterThanOrEqual(4);
  });
});

describe("storage", () => {
  test("after each create, PATCH and PUT, the stored column, the whole row and a text dump of every table hold no header value", async () => {
    const workspace = await setUpWorkspace();
    const { pool } = workspace;
    const values: string[] = [];
    const header = (name: string, label: string): HeaderInput => {
      const value = fakeValue(label);
      values.push(value);
      return { name, value };
    };
    const first = await startRecordingReceiver();
    const second = await startRecordingReceiver();
    const description = fakeValue("description-in-the-row");
    const leaks: { step: string; table: string; leaked: string[] }[] = [];
    const dumpAfter = async (step: string) => {
      const { rows: tables } = await pool.query<{ name: string }>(
        "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
      );
      expect(tables.map(({ name }) => name)).toContain("webhook_subscription");
      for (const { name } of tables) {
        const dump = await pool.query<{ text: string | null }>(
          `SELECT string_agg(t::text, E'\\n') AS text FROM "${name}" t`,
        );
        const text = dump.rows[0]?.text ?? "";
        const found = leaked(text, values);
        if (found.length > 0) leaks.push({ step, table: name, leaked: found });
        if (name === "webhook_subscription") {
          expect(leaked(text, [description]), step).toEqual([description]);
        }
      }
    };
    const created = WebhookWithSecret.parse(
      (
        await createWebhook(workspace, {
          url: first.url,
          description,
          customHeaders: [
            header("Authorization", "create"),
            header("X-Fake", "create-2"),
          ],
        })
      ).body,
    );
    await dumpAfter("POST /webhooks");
    accepted(
      await patchWebhook(workspace, created.id, {
        url: first.url,
        customHeaders: [header("X-Fake", "patch")],
      }),
    );
    await dumpAfter("PATCH customHeaders");
    const finalOwnerHeaders = [header("X-Fake-Moved", "patch-url")];
    accepted(
      await patchWebhook(workspace, created.id, {
        url: second.url,
        customHeaders: finalOwnerHeaders,
      }),
    );
    await dumpAfter("PATCH url and customHeaders");
    const agent = await addAgent(workspace, "stored-agent");
    accepted(
      await putAgentWebhook(workspace, agent.id, {
        url: first.url,
        customHeaders: [header("X-Fake-Agent", "put-create")],
      }),
      201,
    );
    await dumpAfter("PUT agent webhook, creating");
    const finalAgentHeaders = [header("X-Fake-Agent", "put-change")];
    accepted(
      await putAgentWebhook(workspace, agent.id, {
        url: first.url,
        customHeaders: finalAgentHeaders,
      }),
    );
    await dumpAfter("PUT agent webhook, changing");
    expect(leaks).toEqual([]);

    const { rows } = await pool.query<{
      url: string;
      custom_headers: unknown;
    }>(
      "SELECT url, custom_headers FROM webhook_subscription ORDER BY owner_kind::text",
    );
    expect(rows).toEqual([
      {
        url: first.url,
        custom_headers: finalAgentHeaders.map(({ name }) => ({
          name,
          sealedValue: expect.any(String),
        })),
      },
      {
        url: second.url,
        custom_headers: finalOwnerHeaders.map(({ name }) => ({
          name,
          sealedValue: expect.any(String),
        })),
      },
    ]);
    const column = await pool.query<{ text: string }>(
      "SELECT string_agg(custom_headers::text, E'\\n') AS text FROM webhook_subscription",
    );
    expect(leaked(column.rows[0]?.text ?? "", values)).toEqual([]);
  });
});

describe("a URL change", () => {
  test.each(surfaces)(
    "$label: a new URL without customHeaders removes the headers, the response shows none, and the new URL receives no value",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const before = await startRecordingReceiver();
      const after = await startRecordingReceiver();
      const stored: HeaderInput[] = [
        { name: "Authorization", value: `Bearer ${fakeValue("old-url")}` },
      ];
      const hook = await surface.create(workspace, before.url, stored);
      const moved = accepted(
        await surface.change(workspace, hook, before.url, { url: after.url }),
      );
      expect(moved).toMatchObject({ url: after.url, customHeaders: [] });
      expect(await readWebhook(workspace, hook.id)).toMatchObject({
        url: after.url,
        customHeaders: [],
      });
      await pingAndDispatch(workspace, hook.id);
      const [delivery] = requestsAt(after, 1);
      if (!delivery) throw new Error("The delivery did not arrive");
      expect(headerOf(delivery, "authorization")).toEqual([]);
      expect(
        leaked(
          wholeRequest(delivery),
          stored.map(({ value }) => value),
        ),
      ).toEqual([]);
      expect(before.requestsStarted).toBe(0);
    },
  );

  test.each(surfaces)(
    "$label: the same URL without customHeaders keeps the headers",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const receiver = await startRecordingReceiver();
      const stored: HeaderInput[] = [
        { name: "X-Fake-Kept", value: fakeValue("kept") },
      ];
      const hook = await surface.create(workspace, receiver.url, stored);
      const same = accepted(
        await surface.change(workspace, hook, receiver.url, {
          url: receiver.url,
        }),
      );
      expect(same).toMatchObject({
        url: receiver.url,
        customHeaders: namesOf(stored),
      });
      await pingAndDispatch(workspace, hook.id);
      const [delivery] = requestsAt(receiver, 1);
      if (!delivery) throw new Error("The delivery did not arrive");
      expect(headerOf(delivery, "x-fake-kept")).toEqual([stored[0]?.value]);
    },
  );

  test("a PATCH that leaves out url and customHeaders keeps the headers, whatever else it changes", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startRecordingReceiver();
    const stored: HeaderInput[] = [
      { name: "X-Fake-Kept", value: fakeValue("kept") },
    ];
    const hook = await workspaceWebhook.create(workspace, receiver.url, stored);
    for (const change of [
      {},
      { description: "renamed" },
      { filter: { types: ["webhook.*"], projectIds: [] } },
      { disabledReason: "paused" },
      { disabledReason: null },
    ]) {
      expect(
        accepted(await patchWebhook(workspace, hook.id, change)).customHeaders,
        JSON.stringify(change),
      ).toEqual(namesOf(stored));
    }
    await pingAndDispatch(workspace, hook.id);
    const [delivery] = requestsAt(receiver, 1);
    if (!delivery) throw new Error("The delivery did not arrive");
    expect(headerOf(delivery, "x-fake-kept")).toEqual([stored[0]?.value]);
  });

  test.each(surfaces)(
    "$label: a new URL with customHeaders stores the new set for the new URL",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const before = await startRecordingReceiver();
      const after = await startRecordingReceiver();
      const old: HeaderInput[] = [
        { name: "X-Fake-Token", value: fakeValue("for-the-old-url") },
      ];
      const replacement: HeaderInput[] = [
        { name: "X-Fake-Token", value: fakeValue("for-the-new-url") },
        { name: "X-Fake-Extra", value: fakeValue("extra") },
      ];
      const hook = await surface.create(workspace, before.url, old);
      expect(
        accepted(
          await surface.change(workspace, hook, before.url, {
            url: after.url,
            customHeaders: replacement,
          }),
        ),
      ).toMatchObject({ url: after.url, customHeaders: namesOf(replacement) });
      await pingAndDispatch(workspace, hook.id);
      const [delivery] = requestsAt(after, 1);
      if (!delivery) throw new Error("The delivery did not arrive");
      expect(headerOf(delivery, "x-fake-token")).toEqual([
        replacement[0]?.value,
      ]);
      expect(headerOf(delivery, "x-fake-extra")).toEqual([
        replacement[1]?.value,
      ]);
      expect(
        leaked(
          wholeRequest(delivery),
          old.map(({ value }) => value),
        ),
      ).toEqual([]);
      expect(before.requestsStarted).toBe(0);
    },
  );

  test.each(surfaces)(
    "$label: an empty customHeaders list removes the headers",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const receiver = await startRecordingReceiver();
      const stored: HeaderInput[] = [
        { name: "X-Fake-Removed", value: fakeValue("removed") },
      ];
      const hook = await surface.create(workspace, receiver.url, stored);
      expect(
        accepted(
          await surface.change(workspace, hook, receiver.url, {
            customHeaders: [],
          }),
        ).customHeaders,
      ).toEqual([]);
      expect((await readWebhook(workspace, hook.id)).customHeaders).toEqual([]);
      await pingAndDispatch(workspace, hook.id);
      const [delivery] = requestsAt(receiver, 1);
      if (!delivery) throw new Error("The delivery did not arrive");
      expect(headerOf(delivery, "x-fake-removed")).toEqual([]);
      expect(
        leaked(
          wholeRequest(delivery),
          stored.map(({ value }) => value),
        ),
      ).toEqual([]);
    },
  );

  test.each(surfaces)(
    "$label: a URL that differs from the stored one only in its string still removes the headers",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const receiver = await startRecordingReceiver();
      const stored: HeaderInput[] = [
        { name: "X-Fake-Token", value: fakeValue("exact-url") },
      ];
      const hook = await surface.create(workspace, receiver.url, stored);
      const otherString = `${receiver.url}?v=2`;
      expect(
        accepted(
          await surface.change(workspace, hook, receiver.url, {
            url: otherString,
          }),
        ),
      ).toMatchObject({ url: otherString, customHeaders: [] });
      await pingAndDispatch(workspace, hook.id);
      const [delivery] = requestsAt(receiver, 1);
      if (!delivery) throw new Error("The delivery did not arrive");
      expect(delivery.path).toBe("/hook?v=2");
      expect(
        leaked(
          wholeRequest(delivery),
          stored.map(({ value }) => value),
        ),
      ).toEqual([]);
    },
  );
});

const serverHeaderNames = [
  "content-type",
  "user-agent",
  "webhook-id",
  "webhook-timestamp",
  "webhook-signature",
  "resolay-event-type",
  "resolay-event-seq",
  "resolay-delivery-attempt",
  "resolay-prev-seq",
];

function headerNames(rawHeaders: readonly string[]): string[] {
  return rawHeaders
    .filter((_, index) => index % 2 === 0)
    .map((name) => name.toLowerCase())
    .sort();
}

describe("signatures and the server's headers", () => {
  test("a delivery with custom headers verifies with standardwebhooks and carries the server headers of a delivery without them, plus the custom ones", async () => {
    const workspace = await setUpWorkspace();
    const plain = await startRecordingReceiver();
    const custom = await startRecordingReceiver();
    const plainHook = await workspaceWebhook.create(workspace, plain.url);
    const extra: HeaderInput[] = [
      { name: "Authorization", value: `Bearer ${fakeValue("signed")}` },
      { name: "X-Fake-Tenant", value: fakeValue("tenant") },
    ];
    const customHook = await workspaceWebhook.create(
      workspace,
      custom.url,
      extra,
    );
    await addUser(workspace, "mia");
    await dispatchOnce(dispatcherFor(workspace));
    const [withoutHeaders] = requestsAt(plain, 1);
    const [withHeaders] = requestsAt(custom, 1);
    if (!withoutHeaders || !withHeaders) {
      throw new Error("A delivery did not arrive");
    }
    expect(verified(plainHook.secret, withoutHeaders).type).toBe(
      "actor.created",
    );
    expect(verified(customHook.secret, withHeaders).type).toBe("actor.created");
    expect(headerNames(withHeaders.rawHeaders)).toEqual(
      [
        ...headerNames(withoutHeaders.rawHeaders),
        ...extra.map(({ name }) => name.toLowerCase()),
      ].sort(),
    );
    for (const name of serverHeaderNames) {
      expect(headerOf(withHeaders, name), name).toHaveLength(1);
    }
    for (const name of [
      "content-type",
      "user-agent",
      "webhook-id",
      "resolay-event-type",
      "resolay-event-seq",
      "resolay-delivery-attempt",
      "resolay-prev-seq",
      "content-length",
    ]) {
      expect(headerOf(withHeaders, name), name).toEqual(
        headerOf(withoutHeaders, name),
      );
    }
    expect(headerOf(withHeaders, "content-type")).toEqual(["application/json"]);
    expect(headerOf(withHeaders, "user-agent")).toEqual(["Resolay-Webhooks/1"]);
    expect(withHeaders.body).toBe(withoutHeaders.body);
  });

  test.each([workspaceWebhook, agentWebhookByPut])(
    "$label: during a secret rotation a delivery with custom headers verifies with both the new and the previous secret",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const receiver = await startRecordingReceiver();
      const extra: HeaderInput[] = [
        { name: "X-Fake-Rotation", value: fakeValue("rotation") },
      ];
      const hook = await surface.create(workspace, receiver.url, extra);
      const rotated = await send(
        workspace.app,
        "POST",
        `/api/v1/webhooks/${hook.id}/rotate-secret`,
        { as: workspace.admin },
      );
      expect(rotated.status, rotated.text).toBe(200);
      const { secret, customHeaders } = WebhookWithSecret.parse(rotated.body);
      expect(customHeaders).toEqual(namesOf(extra));
      await pingAndDispatch(workspace, hook.id);
      const [delivery] = requestsAt(receiver, 1);
      if (!delivery) throw new Error("The delivery did not arrive");
      expect(
        headerOf(delivery, "webhook-signature")[0]?.split(" "),
      ).toHaveLength(2);
      expect(verified(hook.secret, delivery).type).toBe("webhook.ping");
      expect(verified(secret, delivery).type).toBe("webhook.ping");
      expect(headerOf(delivery, "x-fake-rotation")).toEqual([extra[0]?.value]);
    },
  );

  test("a reserved name stored through direct SQL neither overrides nor repeats the server's headers", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startRecordingReceiver();
    const hook = await workspaceWebhook.create(workspace, receiver.url);
    const smuggled: HeaderInput[] = [
      "Content-Type",
      "user-agent",
      "Webhook-Signature",
      "WEBHOOK-ID",
      "webhook-timestamp",
      "Resolay-Event-Type",
      "resolay-delivery-attempt",
      "Host",
      "Content-Length",
      "Transfer-Encoding",
      "Connection",
      "Proxy-Authorization",
    ].map((name) => ({ name, value: fakeValue(`smuggled-${name}`) }));
    const allowed: HeaderInput = {
      name: "X-Fake-Allowed",
      value: fakeValue("allowed"),
    };
    await workspace.pool.query(
      "UPDATE webhook_subscription SET custom_headers = $1::jsonb WHERE id = $2",
      [
        JSON.stringify(
          sealCustomHeaders(secretKey, receiver.url, [...smuggled, allowed]),
        ),
        hook.id,
      ],
    );
    await pingAndDispatch(workspace, hook.id);
    const [delivery] = requestsAt(receiver, 1);
    if (!delivery) throw new Error("The delivery did not arrive");
    expect(verified(hook.secret, delivery).type).toBe("webhook.ping");
    expect(
      leaked(
        wholeRequest(delivery),
        smuggled.map(({ value }) => value),
      ),
    ).toEqual([]);
    for (const name of [...serverHeaderNames, "host", "content-length"]) {
      expect(headerOf(delivery, name), name).toHaveLength(1);
    }
    expect(headerOf(delivery, "content-type")).toEqual(["application/json"]);
    expect(headerOf(delivery, "user-agent")).toEqual(["Resolay-Webhooks/1"]);
    expect(headerOf(delivery, "resolay-event-type")).toEqual(["webhook.ping"]);
    expect(headerOf(delivery, "resolay-delivery-attempt")).toEqual(["1"]);
    expect(headerOf(delivery, "proxy-authorization")).toEqual([]);
    expect(headerOf(delivery, "x-fake-allowed")).toEqual([allowed.value]);
  });
});

describe("redirects", () => {
  test.each(
    [
      { surface: workspaceWebhook, status: 301 },
      { surface: workspaceWebhook, status: 302 },
      { surface: workspaceWebhook, status: 303 },
      { surface: workspaceWebhook, status: 307 },
      { surface: workspaceWebhook, status: 308 },
      { surface: agentWebhookByPut, status: 307 },
      { surface: agentWebhookByPut, status: 308 },
    ].map((each) => ({ ...each, label: each.surface.label })),
  )(
    "$label: a $status that points at another receiver sends that receiver nothing",
    async ({ surface, status }) => {
      const workspace = await setUpWorkspace();
      const first = await startRecordingReceiver();
      const elsewhere = await startRecordingReceiver();
      const redirect = {
        status,
        headers: { location: `${elsewhere.url}?from=redirect` },
      };
      first.respondWith([redirect, redirect]);
      const stored: HeaderInput[] = [
        { name: "Authorization", value: `Bearer ${fakeValue("redirect")}` },
      ];
      const hook = await surface.create(workspace, first.url, stored);
      await pingAndDispatch(workspace, hook.id);
      const [delivery] = requestsAt(first, 1);
      if (!delivery) throw new Error("The delivery did not arrive");
      expect(headerOf(delivery, "authorization")).toEqual([stored[0]?.value]);
      await makeDue(workspace);
      await dispatchOnce(dispatcherFor(workspace));
      expect(first.received).toHaveLength(2);
      expect(elsewhere.requestsStarted).toBe(0);
      const { data } = await deliveriesOf(workspace, hook.id);
      expect(data).toMatchObject([
        { state: "pending", attempt: 2, lastStatus: status },
      ]);
    },
  );
});

describe("authorization", () => {
  test("a caller who cannot change a webhook gets the same status with customHeaders as without, and the stored headers stay", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    const receiver = await startRecordingReceiver();
    const elsewhere = await startRecordingReceiver();
    const stored: HeaderInput[] = [
      { name: "X-Fake-Owner", value: fakeValue("owner") },
    ];
    const created = await createWebhook(
      workspace,
      { url: receiver.url, customHeaders: stored },
      ada.credentials,
    );
    expect(created.status, created.text).toBe(201);
    const { id } = WebhookWithSecret.parse(created.body);
    const mia = await person(workspace, "mia");
    const readOnly = await personalToken(workspace, workspace.admin, ["read"]);
    const agent = await addAgent(workspace, "outsider");
    const agentCredentials = await agentToken(workspace, agent);
    const demoted = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${ada.id}`,
      { as: workspace.admin, body: { role: "member" } },
    );
    expect(demoted.status, demoted.text).toBe(200);
    const attempt = fakeValue("unauthorized");
    const callers: [string, Credentials][] = [
      ["the owner after losing admin", ada.credentials],
      ["a member", mia.credentials],
      ["an admin's token without webhooks:manage", readOnly],
      ["an agent", agentCredentials],
      ["nobody", { kind: "anonymous" }],
    ];
    const statuses = [];
    for (const [label, as] of callers) {
      const patch = (body: Record<string, unknown>) =>
        patchWebhook(workspace, id, body, as).then((sent) => sent.status);
      const create = (body: Record<string, unknown>) =>
        createWebhook(workspace, { url: receiver.url, ...body }, as).then(
          (sent) => sent.status,
        );
      const before = await patch({ description: "changed" });
      expect(before, label).toBeGreaterThanOrEqual(400);
      statuses.push({
        label,
        patch: [
          await patch({
            url: receiver.url,
            customHeaders: [{ name: "X-Fake", value: attempt }],
          }),
          await patch({ customHeaders: [] }),
          await patch({ url: elsewhere.url }),
          await patch({
            url: elsewhere.url,
            customHeaders: [{ name: "X-Fake", value: attempt }],
          }),
        ],
        create: [
          await create({
            customHeaders: [{ name: "X-Fake", value: attempt }],
          }),
        ],
        expected: { patch: before, create: await create({}) },
      });
    }
    expect(
      statuses.map(({ label, patch, create }) => ({ label, patch, create })),
    ).toEqual(
      statuses.map(({ label, expected }) => ({
        label,
        patch: [expected.patch, expected.patch, expected.patch, expected.patch],
        create: [expected.create],
      })),
    );
    expect(await readWebhook(workspace, id)).toMatchObject({
      url: receiver.url,
      customHeaders: namesOf(stored),
    });
    const listed = await send(workspace.app, "GET", "/api/v1/webhooks", {
      as: workspace.admin,
    });
    expect(listed.body).toMatchObject({ data: [{ id }] });
    expect((listed.body as { data: unknown[] }).data).toHaveLength(1);
    await pingAndDispatch(workspace, id);
    expect(
      receiver.received.map((request) =>
        headerOf(request, "resolay-event-type"),
      ),
    ).toContainEqual(["webhook.ping"]);
    expect(
      receiver.received.map((request) => headerOf(request, "x-fake-owner")),
    ).toEqual(receiver.received.map(() => [stored[0]?.value]));
    expect(leaked(everythingReceivedBy(receiver), [attempt])).toEqual([]);
    expect(elsewhere.requestsStarted).toBe(0);
  });

  test("a caller who cannot set an agent's webhook gets the same status from PUT with customHeaders as without, and the stored headers stay", async () => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const agent = await addAgentCreatedBy(workspace, alice, "coder");
    const receiver = await startRecordingReceiver();
    const elsewhere = await startRecordingReceiver();
    const stored: HeaderInput[] = [
      { name: "X-Fake-Agent", value: fakeValue("agent-owner") },
    ];
    const created = await putAgentWebhook(workspace, agent.id, {
      url: receiver.url,
      customHeaders: stored,
    });
    expect(created.status, created.text).toBe(201);
    const { id } = WebhookWithSecret.parse(created.body);
    const attempt = fakeValue("unauthorized");
    const callers: [string, Credentials][] = [
      ["the member who created the agent", alice.credentials],
      ["another member", bob.credentials],
      ["the agent itself", await agentToken(workspace, agent)],
      [
        "an admin's token without the admin scope",
        await personalToken(workspace, workspace.admin, ["read"]),
      ],
      ["nobody", { kind: "anonymous" }],
    ];
    const statuses = [];
    for (const [label, as] of callers) {
      const put = (body: Record<string, unknown>) =>
        putAgentWebhook(workspace, agent.id, body, as).then(
          (sent) => sent.status,
        );
      const before = await put({ url: receiver.url });
      expect(before, label).toBeGreaterThanOrEqual(400);
      statuses.push({
        label,
        before,
        after: [
          await put({
            url: receiver.url,
            customHeaders: [{ name: "X-Fake", value: attempt }],
          }),
          await put({ url: receiver.url, customHeaders: [] }),
          await put({ url: elsewhere.url }),
          await put({
            url: elsewhere.url,
            customHeaders: [{ name: "X-Fake", value: attempt }],
          }),
        ],
      });
    }
    expect(statuses.map(({ label, after }) => ({ label, after }))).toEqual(
      statuses.map(({ label, before }) => ({
        label,
        after: [before, before, before, before],
      })),
    );
    expect(await readWebhook(workspace, id)).toMatchObject({
      url: receiver.url,
      customHeaders: namesOf(stored),
    });
    await pingAndDispatch(workspace, id);
    const [delivery] = requestsAt(receiver, 1);
    if (!delivery) throw new Error("The delivery did not arrive");
    expect(headerOf(delivery, "x-fake-agent")).toEqual([stored[0]?.value]);
    expect(leaked(wholeRequest(delivery), [attempt])).toEqual([]);
    expect(elsewhere.requestsStarted).toBe(0);
  });
});

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

function migrationsUpTo(lastTag: string): string {
  const folder = mkdtempSync(join(tmpdir(), "resolay-migrations-"));
  cpSync(migrationsFolder, folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: { tag: string }[];
  };
  const last = journal.entries.findIndex((entry) => entry.tag === lastTag);
  expect(last).toBeGreaterThanOrEqual(0);
  journal.entries = journal.entries.slice(0, last + 1);
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

const allowedWithoutCustomHeaders = new Set([
  ...serverHeaderNames,
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
]);

describe("backward compatibility", () => {
  test("requests without customHeaders behave as before and every subscription response carries customHeaders: []", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const receiver = await startRecordingReceiver();
    const moved = await startRecordingReceiver();
    const agentReceiver = await startRecordingReceiver();
    const created = await createWebhook(workspace, { url: receiver.url });
    const hook = WebhookWithSecret.parse(created.body);
    const responses: [string, Sent, number][] = [
      ["POST /webhooks", created, 201],
      [
        "GET /webhooks/{id}",
        await send(app, "GET", `/api/v1/webhooks/${hook.id}`, { as: admin }),
        200,
      ],
      [
        "PATCH description",
        await patchWebhook(workspace, hook.id, { description: "renamed" }),
        200,
      ],
      [
        "PATCH url",
        await patchWebhook(workspace, hook.id, { url: moved.url }),
        200,
      ],
      [
        "POST rotate-secret",
        await send(app, "POST", `/api/v1/webhooks/${hook.id}/rotate-secret`, {
          as: admin,
        }),
        200,
      ],
    ];
    const agent = await addAgent(workspace, "plain-agent");
    responses.push(
      [
        "PUT agent webhook, creating",
        await putAgentWebhook(workspace, agent.id, { url: agentReceiver.url }),
        201,
      ],
      [
        "PUT agent webhook, same URL",
        await putAgentWebhook(workspace, agent.id, { url: agentReceiver.url }),
        200,
      ],
      [
        "GET agent webhook",
        await send(app, "GET", `/api/v1/agents/${agent.id}/webhook`, {
          as: admin,
        }),
        200,
      ],
    );
    expect(
      responses.map(([label, sent]) => ({
        label,
        status: sent.status,
        customHeaders: (sent.body as { customHeaders?: unknown }).customHeaders,
      })),
    ).toEqual(
      responses.map(([label, , status]) => ({
        label,
        status,
        customHeaders: [],
      })),
    );
    const listed = await send(app, "GET", "/api/v1/webhooks", { as: admin });
    expect(listed.status).toBe(200);
    expect(
      (listed.body as { data: { customHeaders?: unknown }[] }).data.map(
        (row) => row.customHeaders,
      ),
    ).toEqual([[], []]);

    await pingAndDispatch(workspace, hook.id);
    expect(receiver.requestsStarted).toBe(0);
    const rotatedSecret = WebhookWithSecret.parse(
      responses[4]?.[1].body,
    ).secret;
    expect(
      moved.received.map((request) => verified(rotatedSecret, request).type),
    ).toContain("webhook.ping");
    expect(
      moved.received.flatMap((request) =>
        headerNames(request.rawHeaders).filter(
          (name) => !allowedWithoutCustomHeaders.has(name),
        ),
      ),
    ).toEqual([]);
  });

  test("a subscription stored before the custom headers migration reads as one with no headers and delivers as before", async () => {
    const previous = await createDatabase("empty");
    await migrate(drizzle({ client: previous.pool }), {
      migrationsFolder: migrationsUpTo("0035_activity_order"),
    });
    const workspace = await setUpWorkspace(previous);
    const receiver = await startRecordingReceiver();
    const secret = `whsec_${randomBytes(32).toString("base64")}`;
    const {
      rows: [stored],
    } = await workspace.pool.query<{ id: string }>(
      `INSERT INTO webhook_subscription
         (owner_id, owner_kind, url, description, filter, signing_secret, fanout_seq, last_matched_seq)
       VALUES ($1, 'human', $2, '', '{"types": [], "projectIds": []}', $3,
         (SELECT coalesce(max(seq), 0) FROM event), 0)
       RETURNING id`,
      [await adminId(workspace), receiver.url, seal(secretKey, secret)],
    );
    if (!stored) throw new Error("The old subscription was not stored");

    await migrate(drizzle({ client: workspace.pool }), { migrationsFolder });

    const { rows } = await workspace.pool.query(
      "SELECT custom_headers FROM webhook_subscription",
    );
    expect(rows).toEqual([{ custom_headers: [] }]);
    expect(await readWebhook(workspace, stored.id)).toMatchObject({
      id: stored.id,
      url: receiver.url,
      customHeaders: [],
    });
    const listed = await send(workspace.app, "GET", "/api/v1/webhooks", {
      as: workspace.admin,
    });
    expect(listed.body).toMatchObject({
      data: [{ id: stored.id, customHeaders: [] }],
    });
    await pingAndDispatch(workspace, stored.id);
    const [delivery] = requestsAt(receiver, 1);
    if (!delivery) throw new Error("The delivery did not arrive");
    expect(verified(secret, delivery).type).toBe("webhook.ping");
    expect(
      headerNames(delivery.rawHeaders).filter(
        (name) => !allowedWithoutCustomHeaders.has(name),
      ),
    ).toEqual([]);
    const { data } = await deliveriesOf(workspace, stored.id);
    expect(data).toMatchObject([{ state: "succeeded", attempt: 1 }]);
  });
});
