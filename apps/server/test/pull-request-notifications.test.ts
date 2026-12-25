import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Event, PushPayload } from "@resolay/schema";
import { SMTPServer } from "smtp-server";
import { expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { emailDelivery } from "../src/email/digest.ts";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { githubLink } from "../src/github/client.ts";
import { readDuePullRequest } from "../src/github/reader.ts";
import { repositoryLister } from "../src/http/routes/github.ts";
import { dispatcherFor, loopbackAllowed, secretKey, send } from "./client.ts";
import type { FakeGitHubRequest } from "./fake-github.ts";
import { addAgent, createProject, setMember } from "./fixtures.ts";
import {
  ageList,
  type HostedGitHub,
  startGitHubWithApp,
  storeGitHubApp,
} from "./github-fixtures.ts";
import { settledBeforeTeardown } from "./held-locks.ts";
import {
  type Device,
  deviceOf,
  pushPerson,
  pushWorkspace,
  subscribe,
} from "./push-fixtures.ts";
import { type Receiver, startReceiver } from "./receiver.ts";
import {
  act,
  inboxOf,
  newTask,
  patchTask,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 30_000 });

const web = "https://github.com/acme/web/pull/7";
const webSecond = "https://github.com/acme/web/pull/8";
const secretTitle = "Confidential GitHub PR title 9f8e7d";
const sha = (letter: string) => letter.repeat(40);
const repositoryPath =
  /^\/repos\/([^/]+)\/([^/]+)\/(pulls|commits)\/([^/?]+)(?:\/([a-z-]+))?/;

type Review = { user: number; state: string };
type Run = { status: string; conclusion: string | null };

type HostedPull = {
  title: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  head: string;
  closedAt: string | null;
  requestedReviewers: number;
  reviews: Review[];
  runs: Run[];
};

const approved: Review = { user: 1, state: "APPROVED" };
const changesRequested: Review = { user: 1, state: "CHANGES_REQUESTED" };
const passed: Run = { status: "completed", conclusion: "success" };
const failed: Run = { status: "completed", conclusion: "failure" };
const running: Run = { status: "in_progress", conclusion: null };

function pullOf(changes: Partial<HostedPull> = {}): HostedPull {
  return {
    title: secretTitle,
    state: "open",
    merged: false,
    draft: false,
    head: sha("a"),
    closedAt: null,
    requestedReviewers: 0,
    reviews: [],
    runs: [passed],
    ...changes,
  };
}

function bodyOf(pull: HostedPull, repositoryId: number, part: string) {
  if (part === "pulls") {
    return {
      title: pull.title,
      state: pull.state,
      merged: pull.merged,
      draft: pull.draft,
      closed_at: pull.closedAt,
      head: { sha: pull.head },
      base: { repo: { id: repositoryId } },
      requested_reviewers: Array.from(
        { length: pull.requestedReviewers },
        () => ({ login: "reviewer" }),
      ),
      requested_teams: [],
    };
  }
  if (part === "reviews") {
    return pull.reviews.map(({ user, state }) => ({
      user: { id: user },
      state,
      author_association: "MEMBER",
    }));
  }
  return part === "check-runs"
    ? { total_count: pull.runs.length, check_runs: pull.runs }
    : { state: "pending", total_count: 0 };
}

function hostPulls(hosted: HostedGitHub) {
  const pulls = new Map<string, HostedPull>();
  const others = hosted.github.answer;
  hosted.github.answer = async (request: FakeGitHubRequest) => {
    const [, owner, name, kind, ref, part = kind] =
      request.path.match(repositoryPath) ?? [];
    if (!kind) return others(request);
    const repository = hosted.repositories.find(
      (listed) =>
        listed.owner.login.toLowerCase() === owner &&
        listed.name.toLowerCase() === name,
    );
    const pull = [...pulls].find(
      ([key, { head }]) =>
        key === `${repository?.id}/${ref}` ||
        (key.startsWith(`${repository?.id}/`) && head === ref),
    )?.[1];
    if (!repository || !pull)
      return { status: 404, body: { message: "Not Found" } };
    const body = bodyOf(pull, repository.id, part ?? "");
    const etag = `"${createHash("sha1").update(JSON.stringify(body)).digest("hex")}"`;
    return request.headers["if-none-match"] === etag
      ? { status: 304, headers: { etag } }
      : { status: 200, headers: { etag }, body };
  };
  return pulls;
}

async function startSmtp() {
  const received: { to: string[]; raw: string }[] = [];
  const server = new SMTPServer({
    disabledCommands: ["STARTTLS", "AUTH"],
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        received.push({
          to: session.envelope.rcptTo.map(({ address }) => address),
          raw: Buffer.concat(chunks).toString("utf8"),
        });
        callback();
      });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(resolve)));
  const { port } = server.server.address() as AddressInfo;
  return {
    delivery: emailDelivery(
      {
        smtpUrl: new URL(`smtp://127.0.0.1:${port}`),
        from: "Resolay <resolay@example.test>",
      },
      0,
    ),
    received,
  };
}

function payloadsFor(
  received: readonly { path: string; bytes: Buffer }[],
  device: Device,
) {
  const { pathname } = new URL(device.endpoint);
  return received
    .filter(({ path }) => path === pathname)
    .map((delivery) =>
      PushPayload.parse(
        JSON.parse(device.browser.decrypt(delivery.bytes).toString("utf8")),
      ),
    );
}

function webhookEventsOf(receiver: Receiver) {
  return receiver.received
    .map((delivery) => Event.parse(JSON.parse(delivery.body)))
    .filter((event) => event.type === "pull_request.updated");
}

async function setUpAllChannels() {
  const workspace = await pushWorkspace();
  const hosted = await startGitHubWithApp();
  await storeGitHubApp(workspace, hosted.pem);
  const pulls = hostPulls(hosted);
  pulls.set("42/7", pullOf());
  const smtp = await startSmtp();
  const access = {
    db: database(workspace.pool),
    secretKey,
    github: githubLink(loopbackAllowed, { apiUrl: hosted.github.url }),
  };
  const reader = {
    ...access,
    listRepositories: repositoryLister({ ...access, now: () => new Date() }),
  };
  const team = await createProject(workspace, workspace.admin, "ENG");
  const holder = await pushPerson(workspace, "holder");
  const subscriber = await pushPerson(workspace, "watcher");
  const outsider = await pushPerson(workspace, "outsider");
  await setMember(workspace, team.key, holder.id);
  await setMember(workspace, team.key, subscriber.id);
  const holderDevice = deviceOf(workspace.pushService, "holder-laptop");
  const subscriberDevice = deviceOf(workspace.pushService, "watcher-laptop");
  const outsiderDevice = deviceOf(workspace.pushService, "outsider-laptop");
  await subscribe(workspace, holder.credentials, holderDevice);
  await subscribe(workspace, subscriber.credentials, subscriberDevice);
  await subscribe(workspace, outsider.credentials, outsiderDevice);

  const agent = await addAgent(workspace, "coder");
  const idleAgent = await addAgent(workspace, "reviewer");
  await setMember(workspace, team.key, agent.id);
  await setMember(workspace, team.key, idleAgent.id);
  const agentReceiver = await startReceiver();
  const idleReceiver = await startReceiver();
  await act(
    workspace,
    workspace.admin,
    "PUT",
    `/api/v1/agents/${agent.id}/webhook`,
    {
      url: agentReceiver.url,
    },
  );
  await act(
    workspace,
    workspace.admin,
    "PUT",
    `/api/v1/agents/${idleAgent.id}/webhook`,
    {
      url: idleReceiver.url,
    },
  );

  await reader.listRepositories();
  const dispatch = () =>
    dispatchOnce({ ...dispatcherFor(workspace), email: smtp.delivery });
  const read = async () => {
    await workspace.pool.query("UPDATE pull_request SET next_read_at = now()");
    return readDuePullRequest(reader);
  };
  const change = (changes: Partial<HostedPull>, key = "42/7") =>
    pulls.set(key, pullOf({ ...pulls.get(key), ...changes }));
  const clearMailAndPush = () => {
    smtp.received.length = 0;
    workspace.pushService.received.length = 0;
    agentReceiver.received.length = 0;
    idleReceiver.received.length = 0;
  };
  return {
    workspace,
    hosted,
    pulls,
    smtp,
    reader,
    team,
    holder,
    subscriber,
    outsider,
    holderDevice,
    subscriberDevice,
    outsiderDevice,
    agent,
    idleAgent,
    agentReceiver,
    idleReceiver,
    dispatch,
    read,
    change,
    clearMailAndPush,
  };
}

test("subscriber pull request notifications reach Inbox Other, email, and push without GitHub's title", async () => {
  const ctx = await setUpAllChannels();
  const { workspace, team, holder, subscriber, outsider } = ctx;
  await act(workspace, workspace.admin, "PATCH", `/api/v1/teams/${team.key}`, {
    pullRequestStatuses: { opened: null, merged: null },
  });
  const task = await newTask(workspace, subscriber.credentials, {
    projectId: team.id,
    title: "Ship CSV export",
    assigneeId: holder.id,
    pullRequests: [{ url: web }],
  });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  ctx.clearMailAndPush();

  const cases: [Partial<HostedPull>, string, string][] = [
    [
      { reviews: [changesRequested] },
      "pullRequestChangesRequested",
      "Changes were requested on acme/web#7 for ENG-1 Ship CSV export",
    ],
    [
      { reviews: [approved] },
      "pullRequestApproved",
      "acme/web#7 was approved on ENG-1 Ship CSV export",
    ],
    [
      { state: "closed", closedAt: new Date().toISOString() },
      "pullRequestClosed",
      "acme/web#7 was closed on ENG-1 Ship CSV export",
    ],
    [{ state: "open", closedAt: null }, "", ""],
    [
      { state: "closed", merged: true, closedAt: new Date().toISOString() },
      "pullRequestMerged",
      "acme/web#7 was merged on ENG-1 Ship CSV export",
    ],
  ];

  for (const [update, expectedType, expectedLine] of cases) {
    ctx.change(update);
    expect(await ctx.read()).toBe(true);
    await ctx.dispatch();
    if (!expectedType) {
      expect(
        payloadsFor(workspace.pushService.received, ctx.subscriberDevice),
      ).toEqual([]);
      expect(ctx.smtp.received).toEqual([]);
      continue;
    }
    const [shown] = await inboxOf(workspace, subscriber.credentials);
    expect(shown).toMatchObject({
      type: expectedType,
      category: "pullRequests",
      inboxTab: "other",
      actor: null,
      task: { id: task.id, identifier: "ENG-1", title: "Ship CSV export" },
      pullRequest: { url: web, repository: "acme/web", number: 7 },
    });
    expect(JSON.stringify(shown)).not.toContain(secretTitle);
    const pushes = payloadsFor(
      workspace.pushService.received,
      ctx.subscriberDevice,
    );
    expect(pushes).toMatchObject([
      { title: "ENG-1 Ship CSV export", body: expectedLine },
    ]);
    expect(JSON.stringify(pushes)).not.toContain(secretTitle);
    const mail = ctx.smtp.received.find(({ to }) =>
      to.includes("watcher@example.test"),
    );
    expect(mail?.raw).toContain(expectedLine);
    expect(mail?.raw).not.toContain(secretTitle);
    expect(await inboxOf(workspace, outsider.credentials)).toEqual([]);
    expect(
      payloadsFor(workspace.pushService.received, ctx.outsiderDevice),
    ).toEqual([]);
    expect(
      ctx.smtp.received.filter(({ to }) =>
        to.includes("outsider@example.test"),
      ),
    ).toEqual([]);
    ctx.clearMailAndPush();
  }
});

test("failing checks notify only the human holder in Priority across Inbox, email, and push, never for closed pull requests, and never show GitHub's title", async () => {
  const ctx = await setUpAllChannels();
  const { workspace, team, holder, subscriber } = ctx;
  const task = await newTask(workspace, subscriber.credentials, {
    projectId: team.id,
    title: "Export invoices",
    assigneeId: holder.id,
    pullRequests: [{ url: web }],
  });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  await act(
    workspace,
    holder.credentials,
    "POST",
    `/api/v1/notifications/${(await inboxOf(workspace, holder.credentials))[0]?.id}/archive`,
  );
  ctx.clearMailAndPush();

  ctx.change({
    draft: true,
    requestedReviewers: 1,
    title: "Another secret title",
  });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  expect(await inboxOf(workspace, holder.credentials)).toEqual([]);
  expect(await inboxOf(workspace, subscriber.credentials)).toEqual([]);
  expect(ctx.smtp.received).toEqual([]);

  ctx.change({ runs: [failed] });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();

  const [shown] = await inboxOf(workspace, holder.credentials);
  expect(shown).toMatchObject({
    type: "pullRequestChecksFailed",
    category: "pullRequests",
    inboxTab: "priority",
    actor: null,
    task: { id: task.id, identifier: "ENG-1" },
    pullRequest: { url: web, repository: "acme/web", number: 7 },
  });
  expect(JSON.stringify(shown)).not.toContain("Another secret title");
  expect(await inboxOf(workspace, subscriber.credentials)).toEqual([]);
  const pushes = payloadsFor(workspace.pushService.received, ctx.holderDevice);
  expect(pushes).toMatchObject([
    {
      title: "ENG-1 Export invoices",
      body: "Checks failed on acme/web#7 for ENG-1 Export invoices",
    },
  ]);
  expect(JSON.stringify(pushes)).not.toContain("Another secret title");
  expect(
    payloadsFor(workspace.pushService.received, ctx.subscriberDevice),
  ).toEqual([]);
  const holderMail = ctx.smtp.received.find(({ to }) =>
    to.includes("holder@example.test"),
  );
  expect(holderMail?.raw).toContain(
    "Checks failed on acme/web#7 for ENG-1 Export invoices",
  );
  expect(holderMail?.raw).not.toContain("Another secret title");
  expect(
    ctx.smtp.received.filter(({ to }) => to.includes("watcher@example.test")),
  ).toEqual([]);

  ctx.clearMailAndPush();
  ctx.change({
    state: "closed",
    closedAt: new Date().toISOString(),
    runs: [passed],
  });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  await act(
    workspace,
    holder.credentials,
    "POST",
    `/api/v1/notifications/${(await inboxOf(workspace, holder.credentials))[0]?.id}/archive`,
  );
  ctx.clearMailAndPush();
  ctx.change({ runs: [failed], head: sha("b") });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  expect(await inboxOf(workspace, holder.credentials)).toEqual([]);
  expect(payloadsFor(workspace.pushService.received, ctx.holderDevice)).toEqual(
    [],
  );
});

test("when checks change back and forth, Inbox, email, and push send one message instead of one per transition, and a new commit after reading notifies again", async () => {
  const ctx = await setUpAllChannels();
  const { workspace, team, holder } = ctx;
  const task = await newTask(workspace, workspace.admin, {
    projectId: team.id,
    title: "Stabilize CI",
    assigneeId: holder.id,
    pullRequests: [{ url: web }],
  });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  await act(
    workspace,
    holder.credentials,
    "POST",
    `/api/v1/notifications/${(await inboxOf(workspace, holder.credentials))[0]?.id}/archive`,
  );
  ctx.clearMailAndPush();

  for (const runs of [[failed], [passed], [failed], [running], [failed]]) {
    ctx.change({ runs });
    expect(await ctx.read()).toBe(true);
  }
  await ctx.dispatch();

  const { rows: afterBurst } = await workspace.pool.query(
    "SELECT type FROM notification WHERE user_id = $1 AND type = 'pullRequestChecksFailed'",
    [holder.id],
  );
  expect(afterBurst).toHaveLength(1);
  expect(
    payloadsFor(workspace.pushService.received, ctx.holderDevice),
  ).toHaveLength(1);
  const firstMail = ctx.smtp.received.filter(({ to }) =>
    to.includes("holder@example.test"),
  );
  expect(firstMail).toHaveLength(1);
  expect(firstMail[0]?.raw.match(/Checks failed on acme\/web#7/g)?.length).toBe(
    2,
  );

  for (const runs of [[passed], [failed], [running], [failed]]) {
    ctx.change({ runs });
    expect(await ctx.read()).toBe(true);
    await ctx.dispatch();
  }
  const { rows: afterFlaps } = await workspace.pool.query(
    "SELECT id FROM notification WHERE user_id = $1 AND type = 'pullRequestChecksFailed'",
    [holder.id],
  );
  expect(afterFlaps).toHaveLength(1);
  expect(
    payloadsFor(workspace.pushService.received, ctx.holderDevice),
  ).toHaveLength(1);
  expect(
    ctx.smtp.received.filter(({ to }) => to.includes("holder@example.test")),
  ).toHaveLength(1);

  const [shown] = await inboxOf(workspace, holder.credentials);
  await act(
    workspace,
    holder.credentials,
    "PATCH",
    `/api/v1/notifications/${shown?.id}`,
    {
      read: true,
    },
  );
  ctx.change({ runs: [passed] });
  expect(await ctx.read()).toBe(true);
  ctx.change({ runs: [failed] });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  expect(
    payloadsFor(workspace.pushService.received, ctx.holderDevice),
  ).toHaveLength(1);

  ctx.change({ head: sha("b"), runs: [passed] });
  expect(await ctx.read()).toBe(true);
  ctx.change({ head: sha("b"), runs: [failed] });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  expect(
    payloadsFor(workspace.pushService.received, ctx.holderDevice),
  ).toHaveLength(2);

  ctx.pulls.set("42/8", pullOf({ head: sha("c"), runs: [passed] }));
  written(
    await patchTask(workspace, workspace.admin, task.id, {
      pullRequests: [{ url: webSecond }],
    }),
  );
  expect(await ctx.read()).toBe(true);
  expect(await readDuePullRequest(ctx.reader)).toBe(true);
  ctx.change({ runs: [failed] }, "42/8");
  expect(await ctx.read()).toBe(true);
  expect(await readDuePullRequest(ctx.reader)).toBe(true);
  await ctx.dispatch();
  expect(
    payloadsFor(workspace.pushService.received, ctx.holderDevice),
  ).toHaveLength(3);
});

test("the agent that holds the task receives pull_request.updated on its webhook without GitHub's title, while another agent does not", async () => {
  const ctx = await setUpAllChannels();
  const { workspace, team, agent, agentReceiver, idleReceiver } = ctx;
  const task = await newTask(workspace, workspace.admin, {
    projectId: team.id,
    title: "Fix build",
    assigneeId: agent.id,
    pullRequests: [{ url: web }],
  });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  ctx.clearMailAndPush();

  ctx.change({ runs: [failed] });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();

  const delivered = webhookEventsOf(agentReceiver);
  expect(delivered).toMatchObject([
    {
      type: "pull_request.updated",
      taskId: task.id,
      data: {
        object: { url: web, checks: "failing" },
        previous: { checks: "passing" },
      },
    },
  ]);
  expect(JSON.stringify(agentReceiver.received)).not.toContain(secretTitle);
  expect(webhookEventsOf(idleReceiver)).toEqual([]);

  const removed = await send(
    workspace.app,
    "DELETE",
    `/api/v1/projects/${team.key}/members/${agent.id}`,
    { as: workspace.admin },
  );
  expect(removed.status).toBe(204);
  ctx.clearMailAndPush();
  ctx.change({ runs: [passed] });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  expect(webhookEventsOf(agentReceiver)).toEqual([]);
});

test("L4 holds for Inbox, email, push, and the holding agent's webhook when the app loses the repository or the list ages past 10 minutes", async () => {
  const ctx = await setUpAllChannels();
  const { workspace, team, holder, subscriber, agent, agentReceiver } = ctx;
  await newTask(workspace, subscriber.credentials, {
    projectId: team.id,
    title: "Private repo work",
    assigneeId: holder.id,
    delegateId: agent.id,
    pullRequests: [{ url: web }],
  });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  await act(
    workspace,
    holder.credentials,
    "POST",
    `/api/v1/notifications/${(await inboxOf(workspace, holder.credentials))[0]?.id}/archive`,
  );
  ctx.clearMailAndPush();

  const lost = ctx.hosted.repositories.splice(0, 1);
  await ageList(workspace);
  await ctx.reader.listRepositories();
  ctx.change({ reviews: [approved], runs: [failed] });
  expect(await ctx.read()).toBe(false);
  await ctx.dispatch();
  expect(await inboxOf(workspace, subscriber.credentials)).toEqual([]);
  expect(await inboxOf(workspace, holder.credentials)).toEqual([]);
  expect(workspace.pushService.received).toEqual([]);
  expect(ctx.smtp.received).toEqual([]);
  expect(webhookEventsOf(agentReceiver)).toEqual([]);

  ctx.hosted.repositories.push(...lost);
  await ageList(workspace);
  await ctx.reader.listRepositories();
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  ctx.clearMailAndPush();

  const answer = ctx.hosted.github.answer;
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let held = false;
  ctx.hosted.github.answer = async (request) => {
    const answered = await answer(request);
    if (held || !request.path.endsWith("/pulls/7")) return answered;
    held = true;
    arrived.resolve();
    await released.promise;
    return answered;
  };
  ctx.change({
    state: "closed",
    merged: true,
    closedAt: new Date().toISOString(),
  });
  const reading = ctx.read();
  settledBeforeTeardown(reading);
  await arrived.promise;
  await workspace.pool.query(
    "UPDATE github_app SET listed_at = now() - interval '11 minutes'",
  );
  released.resolve();
  expect(await reading).toBe(false);
  await ctx.dispatch();
  expect(await inboxOf(workspace, subscriber.credentials)).toEqual([]);
  expect(await inboxOf(workspace, holder.credentials)).toEqual([]);
  expect(workspace.pushService.received).toEqual([]);
  expect(ctx.smtp.received).toEqual([]);
  expect(webhookEventsOf(agentReceiver)).toEqual([]);
});

test("when review and checks change in one read, the holder gets the Priority checks notification while another subscriber gets the review notification", async () => {
  const ctx = await setUpAllChannels();
  const { workspace, team, holder, subscriber } = ctx;
  await newTask(workspace, subscriber.credentials, {
    projectId: team.id,
    title: "Combined update",
    assigneeId: holder.id,
    pullRequests: [{ url: web }],
  });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  await act(
    workspace,
    holder.credentials,
    "POST",
    `/api/v1/notifications/${(await inboxOf(workspace, holder.credentials))[0]?.id}/archive`,
  );
  ctx.clearMailAndPush();

  ctx.change({ reviews: [changesRequested], runs: [failed] });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();

  expect(await inboxOf(workspace, holder.credentials)).toMatchObject([
    { type: "pullRequestChecksFailed", inboxTab: "priority" },
  ]);
  expect(await inboxOf(workspace, subscriber.credentials)).toMatchObject([
    { type: "pullRequestChangesRequested", inboxTab: "other" },
  ]);
});

test("without SMTP, an unread failed-checks entry older than the email digest delay still blocks the same commit but lets a later failing commit send a second push", async () => {
  const ctx = await setUpAllChannels();
  const { workspace, team, holder } = ctx;
  await newTask(workspace, workspace.admin, {
    projectId: team.id,
    title: "Push without SMTP",
    assigneeId: holder.id,
    pullRequests: [{ url: web }],
  });
  const dispatchWithoutEmail = () => dispatchOnce(dispatcherFor(workspace));
  expect(await ctx.read()).toBe(true);
  await dispatchWithoutEmail();
  await act(
    workspace,
    holder.credentials,
    "POST",
    `/api/v1/notifications/${(await inboxOf(workspace, holder.credentials))[0]?.id}/archive`,
  );
  ctx.clearMailAndPush();

  ctx.change({ head: sha("a"), runs: [failed] });
  expect(await ctx.read()).toBe(true);
  await dispatchWithoutEmail();
  expect(
    payloadsFor(workspace.pushService.received, ctx.holderDevice),
  ).toHaveLength(1);

  ctx.change({ head: sha("b"), runs: [passed] });
  expect(await ctx.read()).toBe(true);
  ctx.change({ head: sha("b"), runs: [failed] });
  expect(await ctx.read()).toBe(true);
  await dispatchWithoutEmail();
  expect(
    payloadsFor(workspace.pushService.received, ctx.holderDevice),
  ).toHaveLength(1);

  await workspace.pool.query(
    "UPDATE notification SET created_at = now() - interval '16 minutes' WHERE user_id = $1 AND type = 'pullRequestChecksFailed'",
    [holder.id],
  );

  ctx.change({ head: sha("a"), runs: [passed] });
  expect(await ctx.read()).toBe(true);
  ctx.change({ head: sha("a"), runs: [failed] });
  expect(await ctx.read()).toBe(true);
  await dispatchWithoutEmail();
  expect(
    payloadsFor(workspace.pushService.received, ctx.holderDevice),
  ).toHaveLength(1);

  ctx.change({ head: sha("c"), runs: [passed] });
  expect(await ctx.read()).toBe(true);
  ctx.change({ head: sha("c"), runs: [failed] });
  expect(await ctx.read()).toBe(true);
  await dispatchWithoutEmail();
  expect(
    payloadsFor(workspace.pushService.received, ctx.holderDevice),
  ).toHaveLength(2);
});

test("an archived task sends no pull request notification to people, while a completed task keeps them", async () => {
  const ctx = await setUpAllChannels();
  const { workspace, team, holder, subscriber } = ctx;
  const archivedTask = await newTask(workspace, subscriber.credentials, {
    projectId: team.id,
    title: "Archived work",
    assigneeId: holder.id,
    pullRequests: [{ url: web }],
  });
  const completedTask = await newTask(workspace, subscriber.credentials, {
    projectId: team.id,
    title: "Completed work",
    assigneeId: holder.id,
    pullRequests: [{ url: web }],
  });
  const doneId = await statusIdOf(workspace, team.key, "completed");
  written(
    await patchTask(workspace, workspace.admin, completedTask.id, {
      statusId: doneId,
    }),
  );
  const archived = await send(
    workspace.app,
    "POST",
    `/api/v1/tasks/${archivedTask.id}/archive`,
    { as: workspace.admin },
  );
  expect(archived.status).toBe(200);
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();
  for (const user of [holder, subscriber]) {
    for (const item of await inboxOf(workspace, user.credentials)) {
      await act(
        workspace,
        user.credentials,
        "POST",
        `/api/v1/notifications/${item.id}/archive`,
      );
    }
  }
  ctx.clearMailAndPush();

  ctx.change({ reviews: [approved], runs: [failed] });
  expect(await ctx.read()).toBe(true);
  await ctx.dispatch();

  expect(await inboxOf(workspace, holder.credentials)).toMatchObject([
    {
      type: "pullRequestChecksFailed",
      inboxTab: "priority",
      task: { id: completedTask.id },
    },
  ]);
  expect(await inboxOf(workspace, subscriber.credentials)).toMatchObject([
    {
      type: "pullRequestApproved",
      inboxTab: "other",
      task: { id: completedTask.id },
    },
  ]);
  expect(
    payloadsFor(workspace.pushService.received, ctx.holderDevice),
  ).toMatchObject([{ title: "ENG-2 Completed work" }]);
  expect(
    payloadsFor(workspace.pushService.received, ctx.subscriberDevice),
  ).toMatchObject([{ title: "ENG-2 Completed work" }]);
  const holderMail = ctx.smtp.received.find(({ to }) =>
    to.includes("holder@example.test"),
  );
  expect(holderMail?.raw).toContain("ENG-2 Completed work");
  expect(holderMail?.raw).not.toContain("ENG-1 Archived work");
});
