import { createHmac } from "node:crypto";
import { type AddressInfo, connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { AuditEntry, page, problemType } from "@resolay/schema";
import { expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { githubLink } from "../src/github/client.ts";
import { readDuePullRequest } from "../src/github/reader.ts";
import { parseTrustedProxies } from "../src/http/client-address.ts";
import { repositoryLister } from "../src/http/routes/github.ts";
import { seal } from "../src/secret-box.ts";
import { appFor, loopbackAllowed, secretKey, send } from "./client.ts";
import type { FakeGitHubRequest } from "./fake-github.ts";
import {
  addUser,
  createProject,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  ageList,
  connectionOf,
  connectionPath,
  startGitHubWithApp,
  storeGitHubApp,
} from "./github-fixtures.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { newTask, patchTask, written } from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 30_000 });

const webhookPath = "/integrations/github/webhook";
const secretPath = `${connectionPath}/webhook-secret`;
const firstSecret = "first-webhook-secret";
const hour = 60 * 60_000;
const bodyLimit = 2 * 1024 * 1024;
const sha = (letter: string) => letter.repeat(40);

type Delivery = {
  event?: string;
  payload?: unknown;
  body?: string;
  secret?: string;
  signature?: string | null;
  peer?: string;
  headers?: Record<string, string>;
};

const pullDelivery = (
  number = 7,
  repositoryId = 42,
  head: { id: number } | null = { id: repositoryId },
) => ({
  action: "closed",
  repository: { id: repositoryId, full_name: "acme/web" },
  pull_request: {
    number,
    title: "A title that only the delivery says",
    state: "closed",
    merged: true,
    head: { repo: head },
    base: { repo: { id: repositoryId } },
  },
});
const suiteDelivery = (headSha: string, repositoryId = 42) => ({
  action: "completed",
  repository: { id: repositoryId },
  check_suite: { head_sha: headSha, pull_requests: [] },
});
const statusDelivery = (headSha: string, repositoryId = 42) => ({
  sha: headSha,
  state: "success",
  repository: { id: repositoryId },
});
const byHeadCommit = [
  ["check_suite", suiteDelivery],
  ["status", statusDelivery],
] as const;

function signatureOf(body: string, secret = firstSecret) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function watchedBody() {
  const watched = {
    pulls: 0,
    stream: () =>
      new ReadableStream(
        {
          pull: (controller) => {
            watched.pulls += 1;
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
  };
  return watched;
}

function watchedPlaces() {
  const timers = vi.spyOn(globalThis, "setTimeout");
  onTestFinished(() => {
    timers.mockRestore();
  });
  const waiting = () =>
    timers.mock.calls.filter(([, delay]) => delay === 5_000).length;
  return async (...deliveries: Promise<unknown>[]) => {
    let answered = false;
    for (const delivery of deliveries) {
      settledBeforeTeardown(delivery);
      delivery.finally(() => {
        answered = true;
      });
    }
    const end = Date.now() + 5_000;
    while (waiting() < deliveries.length) {
      if (answered) throw new Error("A delivery did not wait for a place");
      if (Date.now() > end) throw new Error("No delivery waits for a place");
      await sleep(5);
    }
    expect(answered).toBe(false);
    expect(waiting()).toBe(deliveries.length);
  };
}

function useFakeDeadlines() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

function slowDelivery(
  app: Workspace["app"],
  length: Record<string, string>,
  remoteAddress: string,
) {
  const waiting = Promise.withResolvers<void>();
  let sent = false;
  const body = new ReadableStream({
    pull: async (controller) => {
      if (sent) {
        waiting.resolve();
        await new Promise(() => {});
      }
      sent = true;
      controller.enqueue(new Uint8Array(8));
    },
  });
  const headers = { ...length, "x-hub-signature-256": signatureOf("") };
  const answer = app.request(
    new Request(`https://resolay.test${webhookPath}`, {
      method: "POST",
      headers,
      body,
      duplex: "half",
    } as RequestInit),
    undefined,
    { incoming: { socket: { remoteAddress } } },
  );
  const status = Promise.resolve(answer).then((response) => response.status);
  return { status, waiting: waiting.promise };
}

async function serverWithWebhook() {
  const workspace = await setUpWorkspace();
  const clock = { ahead: 0 };
  const now = () => Date.now() + clock.ahead;
  const hosted = await startGitHubWithApp({ now });
  const { pool } = workspace;
  const app = appFor(workspace, {
    githubApiUrl: hosted.github.url,
    now: () => new Date(now()),
    webApp: { root: "/nowhere", indexHtml: "<title>Resolay</title>" },
  });
  const pulls = new Map([
    [7, { title: "Add export", head: sha("a") }],
    [8, { title: "Fix import", head: sha("b") }],
  ]);
  const others = hosted.github.answer;
  hosted.github.answer = (request: FakeGitHubRequest) => {
    const [, kind, ref, part] =
      request.path.match(
        /^\/repos\/acme\/web\/(pulls|commits)\/(\w+)(?:\/([a-z-]+))?/,
      ) ?? [];
    if (part === "reviews") return { status: 200, body: [] };
    if (part === "check-runs") return { status: 200, body: { check_runs: [] } };
    if (part === "status")
      return { status: 200, body: { state: "pending", total_count: 0 } };
    const pull = kind === "pulls" ? pulls.get(Number(ref)) : undefined;
    if (!pull) return others(request);
    return {
      status: 200,
      body: {
        title: pull.title,
        state: "open",
        merged: false,
        draft: false,
        closed_at: null,
        head: { sha: pull.head },
        base: { repo: { id: 42 } },
        requested_reviewers: [],
        requested_teams: [],
      },
    };
  };
  await storeGitHubApp(workspace, hosted.pem);
  const access = {
    db: database(pool),
    secretKey,
    github: githubLink(loopbackAllowed, { apiUrl: hosted.github.url }),
  };
  const listRepositories = repositoryLister({
    ...access,
    now: () => new Date(),
  });
  const reader = { ...access, listRepositories };
  const storeSecret = (...secrets: string[]) =>
    pool.query("UPDATE github_app SET webhook_secrets = $1", [
      seal(secretKey, JSON.stringify(secrets)),
    ]);
  await storeSecret(firstSecret);

  const deliver = async ({
    event = "pull_request",
    payload = pullDelivery(),
    body = JSON.stringify(payload),
    secret = firstSecret,
    signature = signatureOf(body, secret),
    peer = "140.82.112.9",
    headers = {},
  }: Delivery = {}) => {
    const response = await app.request(
      webhookPath,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          ...(signature === null ? {} : { "x-hub-signature-256": signature }),
          ...headers,
        },
        body,
      },
      { incoming: { socket: { remoteAddress: peer } } },
    );
    return { status: response.status, text: await response.text() };
  };
  const statusOf = async (delivery?: Delivery) =>
    (await deliver(delivery)).status;

  return {
    workspace,
    app,
    owner: workspace.admin,
    hosted,
    clock,
    pulls,
    webhooks: hosted.webhooks,
    storeSecret,
    deliver,
    statusOf,
    read: () => readDuePullRequest(reader),
    readsOf: (number: number) =>
      hosted
        .requestsTo("/repos/")
        .filter(({ path }) => path.endsWith(`/pulls/${number}`)).length,
    link: async (...numbers: number[]) => {
      const team = await createProject(workspace, workspace.admin, "ENG");
      const task = await newTask(workspace, workspace.admin, {
        projectId: team.id,
        title: "Ship the export",
        pullRequests: numbers.map((number) => ({
          url: `https://github.com/acme/web/pull/${number}`,
        })),
      });
      await listRepositories();
      for (const _ of numbers) {
        expect(await readDuePullRequest(reader)).toBe(true);
      }
      await pass(60);
      expect(await readDuePullRequest(reader)).toBe(false);
      return task;
    },
    pass,
    titles: async (taskId: string) => {
      const sent = await send(
        app,
        "GET",
        `/api/v1/tasks/${taskId}?include=pullRequests`,
        { as: workspace.admin },
      );
      const { pullRequests } = sent.body as {
        pullRequests: { details: { title: string } | null }[];
      };
      return pullRequests.map(({ details }) => details?.title);
    },
    newSecret: () => send(app, "POST", secretPath, { as: workspace.admin }),
  };

  async function pass(seconds: number) {
    await pool.query(
      `UPDATE pull_request SET read_at = read_at - make_interval(secs => $1),
              next_read_at = next_read_at - make_interval(secs => $1),
              claimed_until = claimed_until - make_interval(secs => $1)`,
      [seconds],
    );
  }
}

type Setup = Awaited<ReturnType<typeof serverWithWebhook>>;

function holdFirst({ hosted }: Setup, path: string) {
  const answer = hosted.github.answer;
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let held = false;
  hosted.github.answer = async (request) => {
    const answered = await answer(request);
    if (held || !request.path.startsWith(path)) return answered;
    held = true;
    arrived.resolve();
    await released.promise;
    return answered;
  };
  return { arrived: arrived.promise, release: () => released.resolve() };
}

test("the signature of GitHub's published example is accepted, and one for another secret or another body is not", async () => {
  const { storeSecret, statusOf } = await serverWithWebhook();
  await storeSecret("It's a Secret to Everybody");
  const example = {
    event: "ping",
    body: "Hello, World!",
    signature:
      "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
  };

  expect(await statusOf(example)).toBe(202);
  expect(await statusOf({ ...example, body: "Hello, World?" })).toBe(401);
  await storeSecret("Another secret");
  expect(await statusOf(example)).toBe(401);
});

test.each(["pull_request", "pull_request_review"])(
  "a %s delivery has the pull request read again within seconds, and shows only what GitHub answers to that read",
  async (event) => {
    const { link, deliver, read, readsOf, pulls, pass, titles } =
      await serverWithWebhook();
    const task = await link(7, 8);
    pulls.set(7, { title: "Add CSV export", head: sha("a") });

    expect(await deliver({ event })).toEqual({ status: 202, text: "" });
    expect(await titles(task.id)).toEqual(["Add export", "Fix import"]);
    await pass(2);
    expect(await read()).toBe(true);
    expect(await read()).toBe(false);

    expect(await titles(task.id)).toEqual(["Add CSV export", "Fix import"]);
    expect([readsOf(7), readsOf(8)]).toEqual([2, 1]);
  },
);

test("a pull_request delivery alone has the pull requests of its repository listed within seconds, also for one that no task links, and not for one from a fork", async () => {
  const { workspace, link, statusOf } = await serverWithWebhook();
  await link(7);
  await workspace.pool.query(
    "UPDATE github_repository SET pulls_due_at = now() + interval '5 minutes'",
  );
  const soon = async () => {
    const { rows } = await workspace.pool.query(
      "SELECT github_id::int AS id FROM github_repository WHERE pulls_due_at <= now() + interval '5 seconds'",
    );
    return rows.map(({ id }) => id);
  };

  expect(await statusOf({ event: "pull_request_review" })).toBe(202);
  expect(await statusOf({ payload: pullDelivery(9, 99) })).toBe(202);
  expect(await statusOf({ payload: pullDelivery(9, 42, { id: 99 }) })).toBe(
    202,
  );
  expect(await statusOf({ payload: pullDelivery(9, 42, null) })).toBe(202);
  expect(await soon()).toEqual([]);
  expect(await statusOf({ payload: pullDelivery(9) })).toBe(202);
  expect(await soon()).toEqual([42]);
});

test("an event that Resolay does not know, another pull request and a repository that is not in the list answer 202 and ask for no read", async () => {
  const { link, statusOf, read, pass } = await serverWithWebhook();
  await link(7);

  for (const delivery of [
    { event: "ping" },
    { event: "issues" },
    { event: "constructor" },
    { payload: pullDelivery(9) },
    { payload: pullDelivery(7, 43) },
    { payload: pullDelivery(7, 99) },
    { event: "check_suite", payload: suiteDelivery(sha("c")) },
    { event: "check_suite", payload: suiteDelivery(sha("a"), 99) },
    { event: "status", payload: statusDelivery(sha("c")) },
    { event: "status", payload: statusDelivery(sha("a"), 99) },
  ]) {
    expect(await statusOf(delivery), JSON.stringify(delivery)).toBe(202);
  }
  await pass(20);

  expect(await read()).toBe(false);
});

test("a pull request of a repository that left the list is not read again after a delivery", async () => {
  const { workspace, link, hosted, app, owner, statusOf, read, pass } =
    await serverWithWebhook();
  await link(7);
  hosted.repositories = hosted.repositories.slice(1);
  await ageList(workspace);
  await connectionOf(app, owner);
  const wanted = async () =>
    (await workspace.pool.query("SELECT reads_wanted FROM pull_request")).rows;
  const before = await wanted();

  expect(await statusOf()).toBe(202);
  await pass(20);

  expect(await wanted()).toEqual(before);
  expect(await read()).toBe(false);
});

test("1,000 deliveries from one address for one pull request are one read, and delay neither another pull request nor a person", async () => {
  const { link, statusOf, read, readsOf, pass, app, owner } =
    await serverWithWebhook();
  await link(7, 8);
  const answers: number[] = [];
  const sender = async () => {
    while (answers.length < 1_000) {
      const at = answers.push(0) - 1;
      answers[at] = await statusOf();
    }
  };

  const flood = Promise.all([sender(), sender()]);
  const asked = await send(app, "GET", "/api/v1/me", { as: owner });
  await flood;
  expect(await statusOf({ payload: pullDelivery(8) })).toBe(202);
  await pass(2);

  expect(asked.status).toBe(200);
  expect(answers.filter((status) => status !== 202)).toEqual([]);
  expect([await read(), await read(), await read()]).toEqual([
    true,
    true,
    false,
  ]);
  expect([readsOf(7), readsOf(8)]).toEqual([2, 2]);
});

test("deliveries that keep coming do not postpone the read, and a pull request is read at most every 10 seconds", async () => {
  const { link, statusOf, read, pass } = await serverWithWebhook();
  await link(7);

  await statusOf();
  await pass(1);
  expect(await read()).toBe(false);
  await statusOf();
  await pass(1);
  await statusOf();
  expect(await read()).toBe(true);

  await statusOf();
  await pass(5);
  await statusOf();
  expect(await read()).toBe(false);
  await pass(5);
  expect(await read()).toBe(true);
});

test.each(byHeadCommit)(
  "a %s delivery has the pull requests with its head commit read again",
  async (event, about) => {
    const { link, statusOf, read, readsOf, pass } = await serverWithWebhook();
    await link(7, 8);

    expect(await statusOf({ event, payload: about(sha("b")) })).toBe(202);
    await pass(2);

    expect([await read(), await read()]).toEqual([true, false]);
    expect([readsOf(7), readsOf(8)]).toEqual([1, 2]);
  },
);

async function relinking(setup: Setup, held = 7) {
  const { workspace, link, read, pass, statusOf } = setup;
  const { id } = await link(8);
  const urls = [7, 8].map(
    (number) => `https://github.com/acme/web/pull/${number}`,
  );
  const change = async (body: Record<string, unknown>) =>
    written(await patchTask(workspace, workspace.admin, id, body));
  await change({ pullRequests: [{ url: urls[0] }] });
  expect(await read()).toBe(true);
  await pass(60);
  await workspace.pool.query("UPDATE pull_request SET next_read_at = now()");
  const gate = await heldTransaction(workspace);
  await gate.query(
    "SELECT FROM pull_request WHERE number = $1 FOR NO KEY UPDATE",
    [held],
  );
  return {
    gate,
    unlink: () => change({ removePullRequests: urls }),
    linkAgain: () => change({ pullRequests: urls.map((url) => ({ url })) }),
    suite: () =>
      statusOf({ event: "check_suite", payload: suiteDelivery(sha("c")) }),
  };
}

test("a check suite changes two pull requests in the order of their IDs", async () => {
  const setup = await serverWithWebhook();
  const { pool } = setup.workspace;
  const { gate, suite } = await relinking(setup, 8);
  const { rows } = await pool.query(
    "SELECT number FROM pull_request ORDER BY id",
  );
  expect(rows).toEqual([{ number: 8 }, { number: 7 }]);

  const answer = suite();
  settledBeforeTeardown(answer);
  await untilWaitingOnALock(setup.workspace, {
    waiters: [answer],
    blockedBy: gate.pid,
  });

  await pool.query(
    "SELECT FROM pull_request WHERE number = 7 FOR NO KEY UPDATE NOWAIT",
  );
  await gate.end("COMMIT");
  expect(await answer).toBe(202);
});

test("a check suite that waits for two pull requests which leave a task and come back ends, and so does the change of the task", async () => {
  const setup = await serverWithWebhook();
  const { gate, unlink, linkAgain, suite } = await relinking(setup);

  const answers = await runInLockOrder<unknown>(
    setup.workspace,
    gate,
    suite,
    async () => {
      await unlink();
      await linkAgain();
    },
  );

  expect(answers[0]).toBe(202);
});

test("a check suite does not wait for two pull requests that a task is about to link again", async () => {
  const setup = await serverWithWebhook();
  const { gate, unlink, linkAgain, suite } = await relinking(setup);
  await unlink();
  const linking = linkAgain();
  settledBeforeTeardown(linking);
  await untilWaitingOnALock(setup.workspace, {
    waiters: [linking],
    blockedBy: gate.pid,
  });

  const answer = suite();
  settledBeforeTeardown(answer);
  const waits = untilWaitingOnALock(setup.workspace, {
    waiters: [answer],
    atLeast: 2,
  }).then(() => "waits");
  expect(await Promise.race([answer, waits])).toBe(202);
  await gate.end("COMMIT");
  await linking;
});

test("a check suite for a head commit that is not stored yet has a pull request read again whose read is under way or due", async () => {
  const setup = await serverWithWebhook();
  const { link, statusOf, read, readsOf, pulls, pass } = setup;
  await link(7, 8);
  const suite = { event: "check_suite", payload: suiteDelivery(sha("c")) };
  pulls.set(7, { title: "Add export", head: sha("c") });
  await statusOf();
  await pass(2);
  const pull = holdFirst(setup, "/repos/acme/web/pulls/7");
  const reading = read();
  await pull.arrived;

  expect(await statusOf(suite)).toBe(202);
  pull.release();
  expect(await reading).toBe(true);
  await pass(10);
  expect([await read(), await read()]).toEqual([true, false]);
  expect([readsOf(7), readsOf(8)]).toEqual([3, 1]);
});

test.each(["the delivery", "the end of the read"])(
  "when a check suite and the end of a read meet and %s comes first, the pull request is read once more",
  async (first) => {
    const setup = await serverWithWebhook();
    const { workspace, link, statusOf, read, pulls, pass } = setup;
    await link(7);
    pulls.set(7, { title: "Add export", head: sha("c") });
    await statusOf();
    await pass(2);
    const last = holdFirst(setup, `/repos/acme/web/commits/${sha("c")}/status`);
    const reading = read();
    settledBeforeTeardown(reading);
    await last.arrived;
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM pull_request FOR UPDATE");
    const deliver = () =>
      statusOf({ event: "check_suite", payload: suiteDelivery(sha("c")) });
    const store = () => {
      last.release();
      return reading;
    };

    const both = first === "the delivery" ? [deliver, store] : [store, deliver];
    const answers = await runInLockOrder<unknown>(
      workspace,
      gate,
      both[0] as () => Promise<unknown>,
      both[1] as () => Promise<unknown>,
    );

    expect(new Set(answers)).toEqual(new Set([202, true]));
    await pass(10);
    expect([await read(), await read()]).toEqual([true, false]);
  },
);

test.each(["repository", "installation", "installation_repositories"])(
  "a %s delivery is answered at once and has the list of repositories read again",
  async (event) => {
    const setup = await serverWithWebhook();
    const { workspace, hosted, statusOf } = setup;
    const listed = async () =>
      (await workspace.pool.query("SELECT name FROM github_repository")).rows;
    const list = holdFirst(setup, "/installation/repositories");

    expect(await statusOf({ event: "issues", payload: {} })).toBe(202);
    expect(hosted.github.requests).toEqual([]);
    expect(await statusOf({ event, payload: {} })).toBe(202);
    await list.arrived;
    expect(await listed()).toEqual([]);
    list.release();

    await vi.waitFor(async () => expect(await listed()).toHaveLength(2));
  },
);

test("a request without a connection answers 404, one without a signature in GitHub's form 401, and neither is read", async () => {
  const { workspace, app, statusOf } = await serverWithWebhook();
  const unread = watchedBody();
  const post = (headers: Record<string, string>) =>
    app.request(
      new Request(`https://resolay.test${webhookPath}`, {
        method: "POST",
        headers,
        body: unread.stream(),
        duplex: "half",
      } as RequestInit),
    );
  const signature = signatureOf("");

  for (const wrong of [
    null,
    "",
    signature.slice(0, -1),
    `${signature}0`,
    signature.toUpperCase(),
    signature.replace("sha256", "sha1"),
  ]) {
    const headers = wrong === null ? {} : { "x-hub-signature-256": wrong };
    expect((await post(headers)).status, String(wrong)).toBe(401);
  }
  await workspace.pool.query("DELETE FROM github_app");
  const absent = await post({ "x-hub-signature-256": signature });

  expect(absent.status).toBe(404);
  expect(unread.pulls).toBe(0);
  expect(await statusOf()).toBe(404);
});

test("a signed delivery that is not JSON, or lacks the field that its event is about, answers 400", async () => {
  const { statusOf } = await serverWithWebhook();
  const repository = { id: 42 };

  expect(await statusOf({ body: "payload=%7B%7D" })).toBe(400);
  for (const [event, payload] of [
    ["pull_request", { pull_request: { number: 7 } }],
    ["pull_request", { repository }],
    ["pull_request_review", { repository, review: {} }],
    ["check_suite", { repository, sha: sha("a") }],
    ["status", { repository, check_suite: { head_sha: sha("a") } }],
  ] as const) {
    expect(
      await statusOf({ event, payload }),
      JSON.stringify([event, payload]),
    ).toBe(400);
  }
});

test("a body of 2 MiB is accepted and a larger one refused with 413, with and without a stated length", async () => {
  const { app, statusOf } = await serverWithWebhook();
  const largest = "x".repeat(bodyLimit);
  const chunked = async (body: string) =>
    (
      await app.request(
        new Request(`https://resolay.test${webhookPath}`, {
          method: "POST",
          headers: {
            "transfer-encoding": "chunked",
            "x-hub-signature-256": signatureOf(body),
          },
          body: new Blob([body]).stream(),
          duplex: "half",
        } as RequestInit),
      )
    ).status;
  const stated = (body: string) =>
    statusOf({
      event: "ping",
      body,
      headers: { "content-length": String(body.length) },
    });

  expect([await stated(largest), await chunked(largest)]).toEqual([202, 202]);
  expect([await stated(`${largest}x`), await chunked(`${largest}x`)]).toEqual([
    413, 413,
  ]);
});

test("after 60 wrong signatures in an hour an address gets 429 before its body is read, and no other address does", async () => {
  const { app, clock, statusOf } = await serverWithWebhook();
  const wrong = { secret: "wrong" };
  for (let sent = 0; sent < 60; sent += 1) {
    expect(await statusOf(wrong)).toBe(401);
    if (sent % 20 === 0) expect(await statusOf()).toBe(202);
  }
  const unread = watchedBody();
  const refused = await app.request(
    new Request(`https://resolay.test${webhookPath}`, {
      method: "POST",
      headers: { "x-hub-signature-256": signatureOf("") },
      body: unread.stream(),
      duplex: "half",
    } as RequestInit),
    undefined,
    { incoming: { socket: { remoteAddress: "140.82.112.9" } } },
  );

  expect(refused.status).toBe(429);
  expect(unread.pulls).toBe(0);
  expect(await statusOf()).toBe(429);
  expect(await statusOf({ peer: "140.82.112.10" })).toBe(202);
  clock.ahead += hour;
  expect(await statusOf()).toBe(202);
});

test("wrong signatures count for the address that a trusted proxy names, apart from its other requests", async () => {
  const { workspace } = await serverWithWebhook();
  const app = appFor(workspace, {
    trustedProxies: parseTrustedProxies("10.0.0.1"),
  });
  const from = (address: string) => ({
    peer: "10.0.0.1",
    headers: {
      "x-forwarded-for": address,
      "x-hub-signature-256": signatureOf("{}", "wrong"),
    },
  });
  for (let sent = 0; sent < 60; sent += 1) {
    await send(app, "POST", webhookPath, { ...from("192.0.2.1"), body: {} });
    await send(app, "GET", "/api/v1/instance", from("192.0.2.2"));
  }

  const statuses = await Promise.all([
    send(app, "POST", webhookPath, { ...from("192.0.2.1"), body: {} }),
    send(app, "POST", webhookPath, { ...from("192.0.2.2"), body: {} }),
    send(app, "GET", "/api/v1/instance", from("192.0.2.1")),
  ]);

  expect(statuses.map(({ status }) => status)).toEqual([429, 401, 200]);
});

async function deliveriesInWork(setup: Setup, ...peers: string[]) {
  const { workspace, link, statusOf } = setup;
  await link(7);
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM pull_request FOR UPDATE");
  const inWork = peers.map((peer) => statusOf({ peer }));
  inWork.forEach(settledBeforeTeardown);
  await untilWaitingOnALock(workspace, {
    waiters: inWork,
    atLeast: peers.length,
  });
  return { gate, inWork };
}

test("five valid deliveries at the same time from one address are all taken", async () => {
  const { workspace, link, statusOf } = await serverWithWebhook();
  await link(7);
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM pull_request FOR UPDATE");
  const untilWaitingForAPlace = watchedPlaces();

  const five = Array.from({ length: 5 }, () => statusOf());
  five.forEach(settledBeforeTeardown);
  await untilWaitingOnALock(workspace, { waiters: five, atLeast: 2 });
  await untilWaitingForAPlace(...five.slice(2));
  await gate.end("COMMIT");

  expect(await Promise.all(five)).toEqual([202, 202, 202, 202, 202]);
});

test("a delivery that finds no place within 5 seconds answers 503 unread while other requests are answered, and the next one is accepted", async () => {
  useFakeDeadlines();
  const setup = await serverWithWebhook();
  const { app, owner, statusOf } = setup;
  const { gate, inWork } = await deliveriesInWork(
    setup,
    "192.0.2.1",
    "192.0.2.1",
    "192.0.2.2",
    "192.0.2.2",
  );
  const untilWaitingForAPlace = watchedPlaces();
  const unread = watchedBody();
  let status = 0;
  const fifth = Promise.resolve(
    app.request(
      new Request(`https://resolay.test${webhookPath}`, {
        method: "POST",
        headers: { "x-hub-signature-256": signatureOf("") },
        body: unread.stream(),
        duplex: "half",
      } as RequestInit),
    ),
  ).then((response) => {
    status = response.status;
  });
  await untilWaitingForAPlace(fifth);

  await vi.advanceTimersByTimeAsync(4_999);
  expect((await send(app, "GET", "/api/v1/me", { as: owner })).status).toBe(
    200,
  );
  expect(status).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  await fifth;
  expect([status, unread.pulls]).toEqual([503, 0]);
  await gate.end("COMMIT");

  expect(await Promise.all(inWork)).toEqual([202, 202, 202, 202]);
  expect(await statusOf()).toBe(202);
});

test("a free place goes to the first waiting delivery whose address has fewer than two in work", async () => {
  const setup = await serverWithWebhook();
  const { workspace, link, statusOf } = setup;
  await link(7, 8);
  const gateOf = async (number: number) => {
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM pull_request WHERE number = $1 FOR UPDATE", [
      number,
    ]);
    return gate;
  };
  const [gate7, gate8] = [await gateOf(7), await gateOf(8)];
  const untilWaitingForAPlace = watchedPlaces();
  const inWork = [7, 7, 8, 8].map((number) =>
    statusOf({ peer: `192.0.2.${number}`, payload: pullDelivery(number) }),
  );
  inWork.forEach(settledBeforeTeardown);
  await untilWaitingOnALock(workspace, { waiters: inWork, atLeast: 4 });
  const ping = (peer: string) => statusOf({ event: "ping", peer });
  let answered = false;
  const sameAddress = ping("192.0.2.7").finally(() => {
    answered = true;
  });
  await untilWaitingForAPlace(sameAddress);
  const otherAddress = ping("192.0.2.9");
  await untilWaitingForAPlace(sameAddress, otherAddress);

  await gate8.end("COMMIT");
  expect(await otherAddress).toBe(202);
  expect(await Promise.all(inWork.slice(2))).toEqual([202, 202]);
  expect(answered).toBe(false);
  await gate7.end("COMMIT");

  expect(await sameAddress).toBe(202);
  expect(await Promise.all(inWork)).toEqual([202, 202, 202, 202]);
});

test("at most eight deliveries of one address and 32 in all wait for a place, and one more answers 503 at once", async () => {
  useFakeDeadlines();
  const setup = await serverWithWebhook();
  const ping = (peer: string) => setup.statusOf({ event: "ping", peer });
  const { gate, inWork } = await deliveriesInWork(
    setup,
    "192.0.2.1",
    "192.0.2.1",
    "192.0.2.2",
    "192.0.2.2",
  );
  const untilWaitingForAPlace = watchedPlaces();
  const waiting = Array.from({ length: 8 }, () => ping("192.0.2.1"));
  await untilWaitingForAPlace(...waiting);

  expect(await ping("192.0.2.1")).toBe(503);
  for (const peer of ["192.0.2.2", "192.0.2.3", "192.0.2.4"]) {
    waiting.push(...Array.from({ length: 8 }, () => ping(peer)));
  }
  await untilWaitingForAPlace(...waiting);
  expect(await ping("192.0.2.5")).toBe(503);
  await gate.end("COMMIT");

  expect(new Set(await Promise.all([...inWork, ...waiting]))).toEqual(
    new Set([202]),
  );
});

test("a delivery whose body is not complete after 10 seconds answers 408 and leaves its place to a waiting one", async () => {
  useFakeDeadlines();
  const { app, statusOf } = await serverWithWebhook();
  const four = [
    { "content-length": "16" },
    { "content-length": "16" },
    { "transfer-encoding": "chunked" },
    { "transfer-encoding": "chunked" },
  ].map((length, at) => slowDelivery(app, length, `192.0.2.${at % 2}`));
  let answered = 0;
  for (const { status } of four) status.then(() => (answered += 1));
  await Promise.all(four.map(({ waiting }) => waiting));
  const untilWaitingForAPlace = watchedPlaces();

  await vi.advanceTimersByTimeAsync(9_999);
  const fifth = statusOf();
  await untilWaitingForAPlace(fifth);
  expect(answered).toBe(0);
  await vi.advanceTimersByTimeAsync(1);

  const statuses = await Promise.all(four.map(({ status }) => status));
  expect(statuses).toEqual([408, 408, 408, 408]);
  expect(await fifth).toBe(202);
});

test.each([
  ["an IPv4 address", "192.0.2.1", "::ffff:192.0.2.1", "::ffff:192.0.2.2"],
  ["an IPv6 network", "2001:db8::1", "2001:db8::ffff:1", "2001:db8:0:1::1"],
])(
  "a third delivery beside two in work from %s waits for a place, and one from another address does not",
  async (_, peer, samePeer, otherPeer) => {
    const setup = await serverWithWebhook();
    const ping = (from: string) =>
      setup.statusOf({ event: "ping", peer: from });
    const { gate, inWork } = await deliveriesInWork(setup, peer, samePeer);
    const untilWaitingForAPlace = watchedPlaces();

    const waiting = [ping(peer), ping(samePeer)];
    await untilWaitingForAPlace(...waiting);
    expect(await ping(otherPeer)).toBe(202);
    await untilWaitingForAPlace(...waiting);
    await gate.end("COMMIT");

    expect(await Promise.all([...inWork, ...waiting])).toEqual([
      202, 202, 202, 202,
    ]);
  },
);

test.each(["408", "413", "a broken connection"])(
  "a delivery that ends with %s counts for its address like a wrong signature",
  async (end) => {
    const { app, statusOf } = await serverWithWebhook();
    const peer = "127.0.0.1";
    for (let sent = 0; sent < 59; sent += 1) {
      expect(await statusOf({ secret: "wrong", peer })).toBe(401);
    }
    expect(await statusOf({ peer })).toBe(202);

    if (end === "408") {
      useFakeDeadlines();
      const slow = slowDelivery(app, { "content-length": "16" }, peer);
      await slow.waiting;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await slow.status).toBe(408);
      vi.useRealTimers();
    } else if (end === "413") {
      const headers = { "content-length": String(bodyLimit + 1) };
      expect(await statusOf({ peer, headers })).toBe(413);
    } else {
      const answered = Promise.withResolvers<void>();
      const server = serve({
        fetch: async (request, env) => {
          const answer = await app.fetch(request, env);
          answered.resolve();
          return answer;
        },
        port: 0,
        hostname: peer,
      });
      onTestFinished(() => {
        server.close();
      });
      await new Promise((resolve) => server.once("listening", resolve));
      const socket = connect((server.address() as AddressInfo).port, peer);
      socket.write(
        `POST ${webhookPath} HTTP/1.1\r\nHost: resolay.test\r\nContent-Length: 16\r\nX-Hub-Signature-256: ${signatureOf("")}\r\n\r\nhalf`,
        () => socket.destroy(),
      );
      await answered.promise;
    }

    expect(await statusOf({ peer })).toBe(429);
    expect(await statusOf()).toBe(202);
  },
);

test("only a POST to the exact path is a delivery, from any origin, and the web app does not answer there", async () => {
  const { app, statusOf } = await serverWithWebhook();

  expect(await statusOf({ headers: { origin: "https://example.test" } })).toBe(
    202,
  );
  for (const method of ["GET", "PUT", "DELETE"]) {
    const sent = await send(app, method, webhookPath);
    expect([sent.status, sent.body], method).toMatchObject([
      404,
      { type: problemType("not-found") },
    ]);
  }
  const old = await send(app, "POST", `/api/v1${webhookPath}`);
  expect(old.status).toBe(404);
});

test("the connection says when the last signed delivery came", async () => {
  const { app, owner, statusOf } = await serverWithWebhook();
  const last = async () => (await connectionOf(app, owner)).lastDeliveryAt;

  await statusOf({ secret: "wrong" });
  expect(await last()).toBeNull();
  const before = Date.now();
  await statusOf({ event: "ping" });

  const at = Date.parse((await last()) ?? "");
  expect(at).toBeGreaterThanOrEqual(before - 1_000);
  expect(at).toBeLessThanOrEqual(Date.now() + 1_000);
});

test("the time of the last delivery is written at most once a minute", async () => {
  const { workspace, app, owner, statusOf } = await serverWithWebhook();
  const last = async () => (await connectionOf(app, owner)).lastDeliveryAt;
  const age = (seconds: number) =>
    workspace.pool.query(
      "UPDATE github_app SET webhook_seen_at = webhook_seen_at - make_interval(secs => $1)",
      [seconds],
    );
  await statusOf();
  await age(50);
  const first = await last();
  await statusOf();
  expect(await last()).toBe(first);

  await age(11);
  await statusOf();
  expect(Date.parse((await last()) ?? "")).toBeGreaterThan(
    Date.parse(first ?? ""),
  );
});

test("a new secret goes to GitHub with the address of the webhook, is never shown, and the old one is accepted for one more hour", async () => {
  const { workspace, app, owner, clock, webhooks, newSecret, statusOf } =
    await serverWithWebhook();

  const replaced = await newSecret();
  expect([replaced.status, replaced.text]).toEqual([204, ""]);
  const [{ secret = "", ...webhook } = {}] = webhooks;
  expect(webhook).toEqual({
    url: `https://resolay.test${webhookPath}`,
    content_type: "json",
    insecure_ssl: "0",
  });
  expect(secret).toMatch(/^[0-9a-f]{64}$/);

  expect([await statusOf(), await statusOf({ secret })]).toEqual([202, 202]);
  clock.ahead += hour - 60_000;
  expect([await statusOf(), await statusOf({ secret })]).toEqual([202, 202]);
  clock.ahead += 60_000;
  expect([await statusOf(), await statusOf({ secret })]).toEqual([401, 202]);

  const audit = await send(app, "GET", "/api/v1/audit-entries", { as: owner });
  const [entry] = page(AuditEntry).parse(audit.body).data;
  expect([entry?.type, entry?.metadata]).toEqual([
    "githubSecretChange",
    { outcome: "success", appId: 4711, secret: "webhookSecret" },
  ]);
  const { rows } = await workspace.pool.query(
    "SELECT webhook_secrets FROM github_app",
  );
  const shown = [
    audit.text,
    (await send(app, "GET", connectionPath, { as: owner })).text,
    rows[0].webhook_secrets.toString("latin1"),
  ].join("\n");
  expect(shown).not.toContain(secret);
  expect(shown).not.toContain(firstSecret);
});

const starts = [
  ["one secret", [firstSecret], 202],
  ["no secret", [], 401],
] as const;

test.each(starts)(
  "with %s at the start, an attempt that GitHub does not confirm is sent again, and the one after makes a new secret",
  async (_, stored, before) => {
    const setup = await serverWithWebhook();
    const { hosted, clock, webhooks, newSecret, statusOf, app, owner } = setup;
    await setup.storeSecret(...stored);
    const answer = hosted.github.answer;
    for (const [status, slug] of [
      [500, "github-unavailable"],
      [401, "github-refused"],
      [422, "github-refused"],
    ] as const) {
      hosted.github.answer = async (request) => {
        await answer(request);
        return { status, body: {} };
      };
      const { body } = await newSecret();
      expect(body).toMatchObject({ type: problemType(slug) });
      expect((body as { detail?: string }).detail, String(status)).toBe(
        status === 422
          ? "GitHub refused to change the webhook for a reason other than the app's key"
          : undefined,
      );
    }
    const secret = webhooks[0]?.secret ?? "";
    clock.ahead += 2 * hour;
    expect([await statusOf(), await statusOf({ secret })]).toEqual([
      before,
      202,
    ]);
    const changes = "/api/v1/audit-entries?type=githubSecretChange";
    const audit = await send(app, "GET", changes, { as: owner });
    expect(audit.body).toMatchObject({ data: [] });

    hosted.github.answer = answer;
    expect((await newSecret()).status).toBe(204);
    expect(new Set(webhooks.map((sent) => sent.secret))).toEqual(
      new Set([secret]),
    );
    clock.ahead += hour;
    expect([await statusOf(), await statusOf({ secret })]).toEqual([401, 202]);
    expect((await newSecret()).status).toBe(204);
    expect(webhooks.at(-1)?.secret).not.toBe(secret);
  },
);

test.each(starts)(
  "with %s at the start, two owners who ask for a new secret at once give GitHub the same one, and the next attempt makes another",
  async (_, stored) => {
    const setup = await serverWithWebhook();
    const { clock, webhooks, newSecret, statusOf } = setup;
    await setup.storeSecret(...stored);
    const change = holdFirst(setup, "/app/hook/config");
    const first = newSecret();
    await change.arrived;

    expect((await newSecret()).status).toBe(204);
    change.release();
    expect((await first).status).toBe(204);

    expect(webhooks).toHaveLength(2);
    const secret = webhooks[0]?.secret ?? "";
    expect(webhooks[1]?.secret).toBe(secret);
    clock.ahead += hour;
    expect([await statusOf(), await statusOf({ secret })]).toEqual([401, 202]);
    expect((await newSecret()).status).toBe(204);
    expect(webhooks[2]?.secret).not.toBe(secret);
  },
);

test("a secret that GitHub confirms after a newer one stays valid beside it until the next attempt, which makes a new one", async () => {
  const setup = await serverWithWebhook();
  const { clock, webhooks, newSecret, statusOf } = setup;
  const change = holdFirst(setup, "/app/hook/config");
  const first = newSecret();
  await change.arrived;
  await newSecret();
  await newSecret();
  change.release();
  expect((await first).status).toBe(204);

  const [late = "", , newest = ""] = webhooks.map(({ secret }) => secret);
  expect(late).not.toBe(newest);
  clock.ahead += hour;
  expect([
    await statusOf(),
    await statusOf({ secret: late }),
    await statusOf({ secret: newest }),
  ]).toEqual([401, 202, 202]);

  expect((await newSecret()).status).toBe(204);
  const next = webhooks[3]?.secret ?? "";
  expect([late, newest]).not.toContain(next);
  clock.ahead += hour;
  expect([
    await statusOf({ secret: late }),
    await statusOf({ secret: newest }),
    await statusOf({ secret: next }),
  ]).toEqual([401, 401, 202]);
});

test("an owner who becomes an admin while the request for a new secret waits gives GitHub none", async () => {
  const { workspace, app, webhooks } = await serverWithWebhook();
  const olga = await addUser(workspace, "olga", "admin");
  const gate = await heldTransaction(workspace);
  await gate.query("UPDATE app_user SET owner = false WHERE actor_id = $1", [
    olga.id,
  ]);
  const replacing = send(app, "POST", secretPath, { as: olga.credentials });
  settledBeforeTeardown(replacing);
  await untilWaitingOnALock(workspace, {
    waiters: [replacing],
    blockedBy: gate.pid,
  });
  await gate.end("COMMIT");

  expect((await replacing).body).toMatchObject({
    type: problemType("workspace-owner-required"),
  });
  expect(webhooks).toEqual([]);
});

test("a new secret for an app that is disconnected while GitHub answers is not stored", async () => {
  const setup = await serverWithWebhook();
  const { app, owner, newSecret, statusOf } = setup;
  const change = holdFirst(setup, "/app/hook/config");
  const replacing = newSecret();
  await change.arrived;
  await send(app, "DELETE", connectionPath, { as: owner });
  change.release();

  expect((await replacing).status).toBe(404);
  expect(await statusOf()).toBe(404);
});

test("after the server's secret key changed no delivery is accepted and a new secret is refused until the app's key is replaced", async () => {
  const { workspace, webhooks, newSecret, statusOf } =
    await serverWithWebhook();
  await workspace.pool.query(
    "UPDATE github_app SET private_key = 'sealed-with-another-key-that-is-gone'::bytea, webhook_secrets = 'sealed-with-another-key-that-is-gone'::bytea",
  );

  expect(await statusOf()).toBe(401);
  expect((await newSecret()).body).toMatchObject({
    type: problemType("github-refused"),
  });
  expect(webhooks).toEqual([]);
});
