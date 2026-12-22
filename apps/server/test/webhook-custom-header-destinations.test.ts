import { randomBytes } from "node:crypto";
import { WebhookSubscription } from "@resolay/schema";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { sealCustomHeaders } from "../src/events/custom-headers.ts";
import { dispatchOnce, maxAttempts } from "../src/events/dispatcher.ts";
import { parseSecretKey } from "../src/secret-box.ts";
import { dispatcherFor, type Sent } from "./client.ts";
import {
  agentWebhookByPut,
  createWebhook,
  deliveriesOf,
  everythingReceivedBy,
  fakeValue,
  type HeaderInput,
  type Hook,
  headerOf,
  leaked,
  makeDue,
  namesOf,
  patchWebhook,
  ping,
  pingAndDispatch,
  putAgentWebhook,
  type RecordingReceiver,
  readWebhook,
  requestsAt,
  type Surface,
  startRecordingReceiver,
  surfaces,
  verified,
  wholeRequest,
  workspaceWebhook,
} from "./custom-header-fixtures.ts";
import { setUpWorkspace, type Workspace } from "./fixtures.ts";
import {
  heldTransaction,
  raceOfThisTest,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";

const unreadable = "custom-headers-unreadable";

async function settledWithin<T>(
  work: Promise<T>,
  milliseconds: number,
  message: string,
): Promise<T> {
  settledBeforeTeardown(work);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function expectStatus(sent: Sent, status = 200): WebhookSubscription {
  expect(sent.status, sent.text).toBe(status);
  return WebhookSubscription.parse(sent.body);
}

describe("a retry after the URL changes", () => {
  test.each(surfaces)(
    "$label: an attempt fails at A with the header, the URL changes to B, and the retry reaches B without it",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const first = await startRecordingReceiver();
      const second = await startRecordingReceiver();
      first.respondWith([{ status: 500 }]);
      const stored: HeaderInput[] = [
        { name: "Authorization", value: `Bearer ${fakeValue("retry")}` },
        { name: "X-Fake-Tenant", value: fakeValue("retry-tenant") },
      ];
      const hook = await surface.create(workspace, first.url, stored);
      await pingAndDispatch(workspace, hook.id);
      const [failed] = requestsAt(first, 1);
      if (!failed) throw new Error("The first attempt did not arrive");
      expect(headerOf(failed, "authorization")).toEqual([stored[0]?.value]);
      expect((await deliveriesOf(workspace, hook.id)).data).toMatchObject([
        { state: "pending", attempt: 1, lastStatus: 500 },
      ]);

      expect(
        expectStatus(
          await surface.change(workspace, hook, first.url, { url: second.url }),
        ).customHeaders,
      ).toEqual([]);
      await makeDue(workspace);
      await dispatchOnce(dispatcherFor(workspace));

      const [retry] = requestsAt(second, 1);
      if (!retry) throw new Error("The retry did not arrive");
      expect(headerOf(retry, "resolay-delivery-attempt")).toEqual(["2"]);
      expect(headerOf(retry, "webhook-id")).toEqual(
        headerOf(failed, "webhook-id"),
      );
      expect(verified(hook.secret, retry).type).toBe("webhook.ping");
      expect(
        leaked(
          everythingReceivedBy(second),
          stored.map(({ value }) => value),
        ),
      ).toEqual([]);
      expect(first.received).toHaveLength(1);
      expect((await deliveriesOf(workspace, hook.id)).data).toMatchObject([
        { state: "succeeded", attempt: 2 },
      ]);
    },
  );
});

describe("a delivery in flight", () => {
  test.each(surfaces)(
    "$label: while A holds a delivery open the URL changes to B, A's request carried the header, and nothing sent to B then or later carries it",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const first = await startRecordingReceiver();
      const second = await startRecordingReceiver();
      const release = Promise.withResolvers<void>();
      raceOfThisTest().barriers.push(() => release.resolve());
      first.respondWith([
        { status: 503, beforeReplying: () => release.promise },
      ]);
      const stored: HeaderInput[] = [
        { name: "Authorization", value: `Bearer ${fakeValue("in-flight")}` },
      ];
      const hook = await surface.create(workspace, first.url, stored);
      await ping(workspace, hook.id);
      const sending = dispatchOnce(dispatcherFor(workspace));
      settledBeforeTeardown(sending);
      const [held] = await first.waitFor(1, 3000);
      if (!held) throw new Error("The delivery did not reach A");
      expect(headerOf(held, "authorization")).toEqual([stored[0]?.value]);

      const moved = await settledWithin(
        surface.change(workspace, hook, first.url, { url: second.url }),
        5000,
        "The URL change waited for the delivery that A holds open",
      );
      expect(expectStatus(moved).customHeaders).toEqual([]);
      release.resolve();
      await sending;

      await ping(workspace, hook.id);
      await makeDue(workspace);
      await dispatchOnce(dispatcherFor(workspace));
      const atSecond = requestsAt(second, 2);
      expect(atSecond).toHaveLength(2);
      expect(
        atSecond.map((request) => headerOf(request, "resolay-event-type")),
      ).toEqual([["webhook.ping"], ["webhook.ping"]]);
      expect(
        leaked(
          everythingReceivedBy(second),
          stored.map(({ value }) => value),
        ),
      ).toEqual([]);
      expect(first.received).toHaveLength(1);
    },
  );

  test.each([workspaceWebhook, agentWebhookByPut])(
    "$label: a URL change that commits after the dispatcher read the webhook and before it sent sends A's value to A only",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const first = await startRecordingReceiver();
      const second = await startRecordingReceiver();
      const stored: HeaderInput[] = [
        {
          name: "Authorization",
          value: `Bearer ${fakeValue("read-then-send")}`,
        },
      ];
      const hook = await surface.create(workspace, first.url, stored);
      await workspace.pool.query(`
      CREATE FUNCTION hold_renewal() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        PERFORM pg_advisory_xact_lock(4242);
        RETURN NEW;
      END $body$;
      CREATE TRIGGER hold_renewal BEFORE UPDATE ON webhook_delivery
        FOR EACH ROW WHEN (OLD.next_attempt_at > now() AND NEW.attempt = OLD.attempt)
        EXECUTE FUNCTION hold_renewal();`);
      const gate = await heldTransaction(workspace);
      await gate.query("SELECT pg_advisory_xact_lock(4242)");
      await ping(workspace, hook.id);
      const sending = dispatchOnce(dispatcherFor(workspace));
      settledBeforeTeardown(sending);
      await untilWaitingOnALock(workspace, {
        waiters: [sending],
        blockedBy: gate.pid,
      });

      expect(
        expectStatus(
          await settledWithin(
            surface.change(workspace, hook, first.url, { url: second.url }),
            5000,
            "The URL change waited for the dispatcher",
          ),
        ).customHeaders,
      ).toEqual([]);
      await gate.end("ROLLBACK");
      await sending;
      await workspace.pool.query(
        "DROP TRIGGER hold_renewal ON webhook_delivery",
      );

      expect(
        leaked(
          everythingReceivedBy(second),
          stored.map(({ value }) => value),
        ),
      ).toEqual([]);
      for (const request of first.received) {
        expect(headerOf(request, "authorization")).toEqual([stored[0]?.value]);
      }
      await pingAndDispatch(workspace, hook.id);
      await makeDue(workspace);
      await dispatchOnce(dispatcherFor(workspace));
      expect(second.received.length).toBeGreaterThanOrEqual(1);
      expect(
        leaked(
          everythingReceivedBy(second),
          stored.map(({ value }) => value),
        ),
      ).toEqual([]);
      expect(
        (await deliveriesOf(workspace, hook.id)).data.map(
          ({ lastError }) => lastError,
        ),
      ).not.toContain(unreadable);
    },
  );
});

type Place = "A" | "B";
type Outcome = { url: Place; header: "none" | "written" };

type Pairing = {
  label: string;
  surface: Surface;
  reset: (
    workspace: Workspace,
    hook: Hook,
    urls: Record<Place, string>,
    headers: HeaderInput[],
  ) => Promise<Sent>;
  writesHeaders: (
    workspace: Workspace,
    hook: Hook,
    urls: Record<Place, string>,
    headers: HeaderInput[],
  ) => Promise<Sent>;
  movesUrl: (
    workspace: Workspace,
    hook: Hook,
    urls: Record<Place, string>,
  ) => Promise<Sent>;
  headersFirst: Outcome;
  urlFirst: Outcome;
};

function agentOf(hook: Hook): string {
  if (hook.agentId === null) throw new Error("This hook has no agent");
  return hook.agentId;
}

const resetByPatch: Pairing["reset"] = (workspace, hook, urls, headers) =>
  patchWebhook(workspace, hook.id, { url: urls.A, customHeaders: headers });
const resetByPut: Pairing["reset"] = (workspace, hook, urls, headers) =>
  putAgentWebhook(workspace, agentOf(hook), {
    url: urls.A,
    customHeaders: headers,
  });

const pairings: Pairing[] = [
  {
    label:
      "PATCH url A with customHeaders against PATCH url B on a workspace webhook",
    surface: workspaceWebhook,
    reset: resetByPatch,
    writesHeaders: (workspace, hook, urls, headers) =>
      patchWebhook(workspace, hook.id, { url: urls.A, customHeaders: headers }),
    movesUrl: (workspace, hook, urls) =>
      patchWebhook(workspace, hook.id, { url: urls.B }),
    headersFirst: { url: "B", header: "none" },
    urlFirst: { url: "A", header: "written" },
  },
  {
    label: "PATCH description against PATCH url on a workspace webhook",
    surface: workspaceWebhook,
    reset: resetByPatch,
    writesHeaders: (workspace, hook) =>
      patchWebhook(workspace, hook.id, { description: "renamed" }),
    movesUrl: (workspace, hook, urls) =>
      patchWebhook(workspace, hook.id, { url: urls.B }),
    headersFirst: { url: "B", header: "none" },
    urlFirst: { url: "B", header: "none" },
  },
  {
    label:
      "PATCH url A with customHeaders against PUT url B on an agent webhook",
    surface: agentWebhookByPut,
    reset: resetByPut,
    writesHeaders: (workspace, hook, urls, headers) =>
      patchWebhook(workspace, hook.id, { url: urls.A, customHeaders: headers }),
    movesUrl: (workspace, hook, urls) =>
      putAgentWebhook(workspace, agentOf(hook), { url: urls.B }),
    headersFirst: { url: "B", header: "none" },
    urlFirst: { url: "A", header: "written" },
  },
  {
    label: "PUT url A with customHeaders against PUT url B on an agent webhook",
    surface: agentWebhookByPut,
    reset: resetByPut,
    writesHeaders: (workspace, hook, urls, headers) =>
      putAgentWebhook(workspace, agentOf(hook), {
        url: urls.A,
        customHeaders: headers,
      }),
    movesUrl: (workspace, hook, urls) =>
      putAgentWebhook(workspace, agentOf(hook), { url: urls.B }),
    headersFirst: { url: "B", header: "none" },
    urlFirst: { url: "A", header: "written" },
  },
  {
    label: "PUT the same url A against PUT url B on an agent webhook",
    surface: agentWebhookByPut,
    reset: resetByPut,
    writesHeaders: (workspace, hook, urls) =>
      putAgentWebhook(workspace, agentOf(hook), { url: urls.A }),
    movesUrl: (workspace, hook, urls) =>
      putAgentWebhook(workspace, agentOf(hook), { url: urls.B }),
    headersFirst: { url: "B", header: "none" },
    urlFirst: { url: "A", header: "none" },
  },
];

type Order = "headers first" | "url first" | "concurrent";

const concurrentRounds = 12;
const orders: Order[] = [
  "headers first",
  "url first",
  ...Array<Order>(concurrentRounds).fill("concurrent"),
  "url first",
  "headers first",
];

describe("concurrent writes", () => {
  test.each(pairings)(
    "$label: every round stores one of the two serial outcomes, both forced lock orders included, no delivery is unreadable, and a value stored for A before the change never reaches B",
    {
      timeout: 120_000,
    },
    async (pairing) => {
      const workspace = await setUpWorkspace();
      const receivers: Record<Place, RecordingReceiver> = {
        A: await startRecordingReceiver(),
        B: await startRecordingReceiver(),
      };
      const urls = { A: receivers.A.url, B: receivers.B.url };
      const name = "X-Fake-Race";
      const hook = await pairing.surface.create(workspace, urls.A);
      const storedBefore: string[] = [];
      const writtenForA: string[] = [];
      for (const [round, order] of orders.entries()) {
        const before = fakeValue(`round-${round}-stored-for-a`);
        const written = fakeValue(`round-${round}-written`);
        storedBefore.push(before);
        writtenForA.push(written);
        expectStatus(
          await pairing.reset(workspace, hook, urls, [{ name, value: before }]),
        );
        const writeHeaders = () =>
          pairing.writesHeaders(workspace, hook, urls, [
            { name, value: written },
          ]);
        const moveUrl = () => pairing.movesUrl(workspace, hook, urls);
        let results: Sent[];
        if (order === "concurrent") {
          results = await Promise.all([writeHeaders(), moveUrl()]);
        } else {
          const gate = await heldTransaction(workspace);
          await gate.query(
            "SELECT 1 FROM webhook_subscription WHERE id = $1 FOR UPDATE",
            [hook.id],
          );
          results =
            order === "headers first"
              ? await runInLockOrder(workspace, gate, writeHeaders, moveUrl)
              : await runInLockOrder(workspace, gate, moveUrl, writeHeaders);
        }
        for (const sent of results) expectStatus(sent);

        const read = await readWebhook(workspace, hook.id);
        const place = (Object.keys(urls) as Place[]).find(
          (key) => urls[key] === read.url,
        );
        const header =
          read.customHeaders.length === 0
            ? "none"
            : JSON.stringify(read.customHeaders) ===
                JSON.stringify(namesOf([{ name, value: written }]))
              ? "written"
              : read.customHeaders;
        const outcome = { url: place ?? read.url, header };
        const allowed =
          order === "headers first"
            ? [pairing.headersFirst]
            : order === "url first"
              ? [pairing.urlFirst]
              : [pairing.headersFirst, pairing.urlFirst];
        expect(allowed, `round ${round}, ${order}`).toContainEqual(outcome);

        const counts = {
          A: receivers.A.received.length,
          B: receivers.B.received.length,
        };
        await pingAndDispatch(workspace, hook.id);
        const target = place ?? "A";
        const other: Place = target === "A" ? "B" : "A";
        const [delivery] = requestsAt(
          receivers[target],
          counts[target] + 1,
        ).slice(counts[target]);
        if (!delivery) throw new Error(`Round ${round} delivered nothing`);
        expect(receivers[other].received).toHaveLength(counts[other]);
        expect(headerOf(delivery, name), `round ${round}, ${order}`).toEqual(
          header === "written" ? [written] : [],
        );
        expect(
          leaked(
            wholeRequest(delivery),
            header === "written" ? storedBefore : [...storedBefore, written],
          ),
        ).toEqual([]);
        expect(leaked(everythingReceivedBy(receivers.B), storedBefore)).toEqual(
          [],
        );
      }
      expect(
        leaked(everythingReceivedBy(receivers.B), [
          ...storedBefore,
          ...writtenForA,
        ]),
      ).toEqual([]);
      const { data } = await deliveriesOf(workspace, hook.id);
      expect(data).toHaveLength(orders.length);
      expect(
        data.filter(
          ({ state, lastError }) => state !== "succeeded" || lastError !== null,
        ),
      ).toEqual([]);
      expect(data.map(({ lastError }) => lastError)).not.toContain(unreadable);
    },
  );
});

describe("a header set names its URL", () => {
  test.each([workspaceWebhook, agentWebhookByPut])(
    "$label: a PATCH with headers and no url is refused before, while and after the URL moves to B, stores nothing, and its value reaches neither receiver",
    { timeout: 60_000 },
    async (surface) => {
      const workspace = await setUpWorkspace();
      const first = await startRecordingReceiver();
      const second = await startRecordingReceiver();
      const name = "X-Fake-Unbound";
      const kept = fakeValue("kept-for-a");
      const hook = await surface.create(workspace, first.url, [
        { name, value: kept },
      ]);
      const refusedValues: string[] = [];
      const headersAlone = (label: string) => {
        const value = fakeValue(label);
        refusedValues.push(value);
        return patchWebhook(workspace, hook.id, {
          customHeaders: [{ name, value }],
        });
      };
      const expectRefused = (sent: Sent) => {
        expect(sent.status, sent.text).toBe(400);
        expect(sent.body).toMatchObject({
          errors: [{ in: "body", pointer: "/url" }],
        });
        expect(leaked(sent.text, refusedValues)).toEqual([]);
      };

      expectRefused(await headersAlone("before-the-move"));
      expect(await readWebhook(workspace, hook.id)).toMatchObject({
        url: first.url,
        customHeaders: [{ name }],
      });

      const gate = await heldTransaction(workspace);
      await gate.query(
        "SELECT 1 FROM webhook_subscription WHERE id = $1 FOR UPDATE",
        [hook.id],
      );
      const moving = surface.change(workspace, hook, first.url, {
        url: second.url,
      });
      settledBeforeTeardown(moving);
      await untilWaitingOnALock(workspace, {
        waiters: [moving],
        blockedBy: gate.pid,
      });
      expectRefused(await headersAlone("while-the-move-waits"));
      await gate.end("COMMIT");
      expect(expectStatus(await moving).customHeaders).toEqual([]);

      for (let round = 0; round < 8; round++) {
        const [settled] = await Promise.all([
          headersAlone(`concurrent-${round}`),
          surface.change(workspace, hook, second.url, { url: second.url }),
        ]);
        expectRefused(settled);
      }
      expectRefused(await headersAlone("after-the-move"));

      expect(await readWebhook(workspace, hook.id)).toMatchObject({
        url: second.url,
        customHeaders: [],
      });
      await pingAndDispatch(workspace, hook.id);
      expect(requestsAt(second, 1)).toHaveLength(1);
      expect(
        leaked(everythingReceivedBy(second), [kept, ...refusedValues]),
      ).toEqual([]);
      expect(leaked(everythingReceivedBy(first), refusedValues)).toEqual([]);
      const { rows } = await workspace.pool.query<{ row: string }>(
        "SELECT webhook_subscription::text AS row FROM webhook_subscription WHERE id = $1",
        [hook.id],
      );
      expect(leaked(rows[0]?.row ?? "", [kept, ...refusedValues])).toEqual([]);
    },
  );

  test("a PATCH with an empty header list needs no url and removes the headers", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startRecordingReceiver();
    const hook = await workspaceWebhook.create(workspace, receiver.url, [
      { name: "X-Fake-Cleared", value: fakeValue("cleared") },
    ]);
    expect(
      expectStatus(
        await patchWebhook(workspace, hook.id, { customHeaders: [] }),
      ),
    ).toMatchObject({ url: receiver.url, customHeaders: [] });
  });

  test.each([workspaceWebhook, agentWebhookByPut])(
    "$label: a write for A that is sent again after the URL moved to B stores its headers for A, and B never receives them",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const first = await startRecordingReceiver();
      const second = await startRecordingReceiver();
      const name = "X-Fake-Replayed";
      const value = fakeValue("replayed-for-a");
      const hook = await surface.create(workspace, first.url);
      const writeForA = () =>
        surface.change(workspace, hook, first.url, {
          url: first.url,
          customHeaders: [{ name, value }],
        });
      expect(expectStatus(await writeForA()).customHeaders).toEqual([{ name }]);
      expect(
        expectStatus(
          await surface.change(workspace, hook, first.url, { url: second.url }),
        ).customHeaders,
      ).toEqual([]);
      await pingAndDispatch(workspace, hook.id);
      expect(requestsAt(second, 1)).toHaveLength(1);

      expect(expectStatus(await writeForA())).toMatchObject({
        url: first.url,
        customHeaders: [{ name }],
      });
      await pingAndDispatch(workspace, hook.id);
      const [delivered] = requestsAt(first, 1);
      if (!delivered) throw new Error("Nothing reached A");
      expect(headerOf(delivered, name)).toEqual([value]);
      expect(second.received).toHaveLength(1);
      expect(leaked(everythingReceivedBy(second), [value])).toEqual([]);
    },
  );
});

async function storeCustomHeaders(
  workspace: Workspace,
  id: string,
  stored: unknown,
): Promise<void> {
  await workspace.pool.query(
    "UPDATE webhook_subscription SET custom_headers = $1::jsonb WHERE id = $2",
    [JSON.stringify(stored), id],
  );
}

async function expectUnreadableAttempts(
  workspace: Workspace,
  hook: Hook,
  receivers: RecordingReceiver[],
  attempts: number,
): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt === 1) await ping(workspace, hook.id);
    else await makeDue(workspace);
    const before = Date.now();
    await dispatchOnce(dispatcherFor(workspace));
    expect(receivers.map((receiver) => receiver.requestsStarted)).toEqual(
      receivers.map(() => 0),
    );
    const { data } = await deliveriesOf(workspace, hook.id);
    expect(data).toMatchObject([
      { state: "pending", attempt, lastStatus: null, lastError: unreadable },
    ]);
    expect(Date.parse(data[0]?.nextAttemptAt ?? "")).toBeGreaterThan(before);
  }
}

describe("the unreadable-header backstop", () => {
  test.each([workspaceWebhook, agentWebhookByPut])(
    "$label: headers sealed for another URL send nothing to the URL that SQL wrote, record custom-headers-unreadable, and retry until the headers are replaced",
    async (surface) => {
      const workspace = await setUpWorkspace();
      const first = await startRecordingReceiver();
      const second = await startRecordingReceiver();
      const stored: HeaderInput[] = [
        { name: "Authorization", value: `Bearer ${fakeValue("backstop")}` },
      ];
      const hook = await surface.create(workspace, first.url, stored);
      await workspace.pool.query(
        "UPDATE webhook_subscription SET url = $1 WHERE id = $2",
        [second.url, hook.id],
      );
      await expectUnreadableAttempts(workspace, hook, [first, second], 2);

      expectStatus(
        await surface.change(workspace, hook, second.url, {
          customHeaders: [],
        }),
      );
      await makeDue(workspace);
      await dispatchOnce(dispatcherFor(workspace));
      const [delivery] = requestsAt(second, 1);
      if (!delivery) throw new Error("The delivery did not arrive");
      expect(headerOf(delivery, "resolay-delivery-attempt")).toEqual(["3"]);
      expect(
        leaked(
          everythingReceivedBy(second),
          stored.map(({ value }) => value),
        ),
      ).toEqual([]);
      expect(first.requestsStarted).toBe(0);
      expect((await deliveriesOf(workspace, hook.id)).data).toMatchObject([
        { state: "succeeded", attempt: 3, lastError: null },
      ]);
    },
  );

  test("headers sealed for this URL under another secret key send nothing, record custom-headers-unreadable, and retry", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startRecordingReceiver();
    const hook = await workspaceWebhook.create(workspace, receiver.url);
    const otherKey = parseSecretKey(randomBytes(32).toString("base64"));
    if (otherKey === null) throw new Error("The other key did not parse");
    const stored: HeaderInput[] = [
      { name: "Authorization", value: `Bearer ${fakeValue("other-key")}` },
    ];
    await storeCustomHeaders(
      workspace,
      hook.id,
      sealCustomHeaders(otherKey, receiver.url, stored),
    );
    await expectUnreadableAttempts(workspace, hook, [receiver], 3);
    expect((await readWebhook(workspace, hook.id)).customHeaders).toEqual(
      namesOf(stored),
    );
  });

  test("a sealed value moved to another header name sends nothing and records custom-headers-unreadable", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startRecordingReceiver();
    const stored: HeaderInput[] = [
      { name: "X-Fake-First", value: fakeValue("first") },
      { name: "X-Fake-Second", value: fakeValue("second") },
    ];
    const hook = await workspaceWebhook.create(workspace, receiver.url, stored);
    const { rows } = await workspace.pool.query<{
      custom_headers: { name: string; sealedValue: string }[];
    }>("SELECT custom_headers FROM webhook_subscription WHERE id = $1", [
      hook.id,
    ]);
    const [first, second] = rows[0]?.custom_headers ?? [];
    if (!first || !second) throw new Error("The headers were not stored");
    await storeCustomHeaders(workspace, hook.id, [
      { name: first.name, sealedValue: second.sealedValue },
      { name: second.name, sealedValue: first.sealedValue },
    ]);
    await expectUnreadableAttempts(workspace, hook, [receiver], 1);
  });

  test("a sealed value copied from a webhook with another URL sends nothing and records custom-headers-unreadable", async () => {
    const workspace = await setUpWorkspace();
    const source = await startRecordingReceiver();
    const target = await startRecordingReceiver();
    const stored: HeaderInput[] = [
      { name: "Authorization", value: `Bearer ${fakeValue("copied")}` },
    ];
    const from = await workspaceWebhook.create(workspace, source.url, stored);
    const to = await workspaceWebhook.create(workspace, target.url);
    await workspace.pool.query(
      `UPDATE webhook_subscription SET custom_headers =
         (SELECT custom_headers FROM webhook_subscription WHERE id = $1)
       WHERE id = $2`,
      [from.id, to.id],
    );
    await expectUnreadableAttempts(workspace, to, [source, target], 1);
  });
});

describe("stderr", () => {
  test("nothing written to stderr during validation failures, failed deliveries, unreadable headers, dead deliveries and a failed write contains a value", {
    timeout: 60_000,
  }, async () => {
    const written: string[] = [];
    const capture = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
    onTestFinished(() => capture.mockRestore());
    const values: string[] = [];
    const header = (name: string, label: string): HeaderInput => {
      const value = fakeValue(label);
      values.push(value);
      return { name, value };
    };
    const workspace = await setUpWorkspace();
    const failing = await startRecordingReceiver();
    const moved = await startRecordingReceiver();

    const refusedValue = header("X-Fake", "refused").value;
    for (const customHeaders of [
      [{ name: "Content-Type", value: refusedValue }],
      [{ name: "X-Fake", value: `${refusedValue}\r\nX-Injected: 1` }],
      [{ name: "X-Fake", value: refusedValue, unknown: refusedValue }],
    ]) {
      expect(
        (await createWebhook(workspace, { url: failing.url, customHeaders }))
          .status,
      ).toBe(400);
    }

    const echoed = header("Authorization", "echoed-by-the-receiver");
    const hook = await workspaceWebhook.create(workspace, failing.url, [
      echoed,
    ]);
    expect(
      (
        await patchWebhook(workspace, hook.id, {
          customHeaders: [{ name: "Host", value: refusedValue }],
        })
      ).status,
    ).toBe(400);
    failing.respondWith(
      Array.from({ length: maxAttempts }, () => ({
        status: 500,
        body: values.join(" "),
        headers: { "x-echo": echoed.value },
      })),
    );
    await ping(workspace, hook.id);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await makeDue(workspace);
      await dispatchOnce(dispatcherFor(workspace));
    }
    expect(failing.received).toHaveLength(maxAttempts);
    expect((await deliveriesOf(workspace, hook.id)).data).toMatchObject([
      { state: "dead", attempt: maxAttempts },
    ]);
    expect((await readWebhook(workspace, hook.id)).disabledReason).toBe(
      "failing",
    );

    const sealed = await workspaceWebhook.create(workspace, failing.url, [
      header("X-Fake-Sealed", "unreadable"),
    ]);
    await workspace.pool.query(
      "UPDATE webhook_subscription SET url = $1 WHERE id = $2",
      [moved.url, sealed.id],
    );
    await ping(workspace, sealed.id);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await makeDue(workspace);
      await dispatchOnce(dispatcherFor(workspace));
    }
    expect(moved.requestsStarted).toBe(0);
    expect((await deliveriesOf(workspace, sealed.id)).data).toMatchObject([
      { state: "dead", attempt: maxAttempts, lastError: unreadable },
    ]);

    const writeFails = await workspaceWebhook.create(workspace, moved.url);
    await workspace.pool.query(`
      CREATE FUNCTION refuse_webhook_write() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        RAISE EXCEPTION 'webhook write refused for the test';
      END $body$;
      CREATE TRIGGER refuse_webhook_write BEFORE UPDATE ON webhook_subscription
        FOR EACH ROW EXECUTE FUNCTION refuse_webhook_write();`);
    const writtenBeforeTheFailedWrite = written.length;
    const refusedWrite = await patchWebhook(workspace, writeFails.id, {
      url: moved.url,
      customHeaders: [header("X-Fake-Write", "failed-write")],
    });
    expect(refusedWrite.status).toBe(500);
    expect(leaked(refusedWrite.text, values)).toEqual([]);
    expect(written.length).toBeGreaterThan(writtenBeforeTheFailedWrite);

    capture.mockRestore();
    expect(leaked(written.join(""), values)).toEqual([]);
  });
});
