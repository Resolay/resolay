import { createHash } from "node:crypto";
import {
  type Event,
  type PullRequestStatuses,
  type Task,
  TaskDetail,
} from "@resolay/schema";
import { expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { deleteGitHubApp } from "../src/db/github.ts";
import { claimPullRequest, storeRead } from "../src/db/pull-requests.ts";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { systemActor } from "../src/events/log.ts";
import { githubLink } from "../src/github/client.ts";
import { readDuePullRequest, startReader } from "../src/github/reader.ts";
import { repositoryLister } from "../src/http/routes/github.ts";
import {
  type Credentials,
  dispatcherFor,
  loopbackAllowed,
  secretKey,
  send,
} from "./client.ts";
import type { FakeGitHubAnswer, FakeGitHubRequest } from "./fake-github.ts";
import { createProject, setMember, setUpWorkspace } from "./fixtures.ts";
import {
  ageList,
  type HostedGitHub,
  startGitHubWithApp,
  storeGitHubApp,
} from "./github-fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { startReceiver } from "./receiver.ts";
import {
  act,
  eventsAfter,
  lastSeq,
  newTask,
  patchTask,
  person,
  projectStatuses,
  readTask,
  written,
} from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 30_000 });

const web = "https://github.com/acme/web/pull/7";
const sha = (letter: string) => letter.repeat(40);
const repositoryPath =
  /^\/repos\/([^/]+)\/([^/]+)\/(pulls|commits)\/([^/?]+)(?:\/([a-z-]+))?/;
const reviewLogin = (user: number) => `reviewer-${user}-who-stays-on-github`;
const permissionPath = (user: number) =>
  `/repos/acme/web/collaborators/${reviewLogin(user)}/permission`;

type Review = { user: number; state: string; association?: string };
type Run = { status: string; conclusion: string | null };

type HostedPull = {
  target?: string | undefined;
  defaultBranch?: string | undefined;
  title: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  head: string;
  closedAt: string | null;
  requestedReviewers: number;
  reviews: Review[];
  runs: Run[];
  status: { state: string; total_count: number };
};

const approved: Review = { user: 1, state: "APPROVED" };
const passed: Run = { status: "completed", conclusion: "success" };

function pullOf(changes: Partial<HostedPull> = {}): HostedPull {
  return {
    title: "Add export",
    state: "open",
    merged: false,
    draft: false,
    head: sha("a"),
    closedAt: null,
    requestedReviewers: 0,
    reviews: [],
    runs: [],
    status: { state: "pending", total_count: 0 },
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
      body: "The description stays on GitHub",
      head: { sha: pull.head, ref: "branch-that-stays-on-github" },
      base: {
        ref: pull.target,
        repo: { id: repositoryId, default_branch: pull.defaultBranch },
      },
      requested_reviewers: Array.from(
        { length: pull.requestedReviewers },
        () => ({ login: "reviewer-who-stays-on-github" }),
      ),
      requested_teams: [],
    };
  }
  if (part === "reviews") {
    return pull.reviews.map(({ user, state, association = "MEMBER" }) => ({
      user: { id: user, login: reviewLogin(user) },
      state,
      author_association: association,
      body: "A review comment that stays on GitHub",
    }));
  }
  return part === "check-runs"
    ? { total_count: pull.runs.length, check_runs: pull.runs }
    : pull.status;
}

function hostPulls(hosted: HostedGitHub) {
  const pulls = new Map<string, HostedPull>();
  const moved = new Set<string>();
  const served: { path: string; status: number; etag: string | undefined }[] =
    [];
  const others = hosted.github.answer;
  const answerTo = (request: FakeGitHubRequest) => {
    const [, owner, name, kind, ref, part = kind] =
      request.path.match(repositoryPath) ?? [];
    if (!kind) return others(request);
    if (moved.has(`${owner}/${name}`)) return { status: 301 };
    const repository = hosted.repositories.find(
      (listed) =>
        listed.owner.login.toLowerCase() === owner &&
        listed.name.toLowerCase() === name,
    );
    const granted = Object(request.grant).repository_ids ?? [];
    const pull = [...pulls].find(
      ([key, { head }]) =>
        key === `${repository?.id}/${ref}` ||
        (key.startsWith(`${repository?.id}/`) && head === ref),
    )?.[1];
    if (!repository || !pull || !granted.includes(repository.id)) {
      return { status: 404, body: { message: "Not Found" } };
    }
    const body = bodyOf(pull, repository.id, part ?? "");
    const hash = createHash("sha1").update(JSON.stringify(body)).digest("hex");
    const etag = `"${hash}"`;
    return request.headers["if-none-match"] === etag
      ? { status: 304, headers: { etag } }
      : { status: 200, headers: { etag }, body };
  };
  hosted.github.answer = async (request) => {
    const answered = await answerTo(request);
    if (repositoryPath.test(request.path)) {
      served.push({
        path: request.path,
        status: answered.status,
        etag: request.headers["if-none-match"],
      });
    }
    return answered;
  };
  return { pulls, moved, served };
}

async function readerWithGitHub() {
  const workspace = await setUpWorkspace();
  const hosted = await startGitHubWithApp();
  await storeGitHubApp(workspace, hosted.pem);
  const { pulls, moved, served } = hostPulls(hosted);
  pulls.set("42/7", pullOf());
  const access = {
    db: database(workspace.pool),
    secretKey,
    github: githubLink(loopbackAllowed, { apiUrl: hosted.github.url }),
  };
  const reader = {
    ...access,
    listRepositories: repositoryLister({ ...access, now: () => new Date() }),
    publicUrl: new URL("https://resolay.example"),
  };
  const team = await createProject(workspace, workspace.admin, "ENG");
  const due = () =>
    workspace.pool.query("UPDATE pull_request SET next_read_at = now()");
  return {
    workspace,
    hosted,
    pulls,
    moved,
    served,
    reader,
    team,
    due,
    row: async () => {
      const { rows } = await workspace.pool.query(
        `SELECT *, next_read_at - now() <= interval '10 seconds' AS soon,
                round(extract(epoch FROM next_read_at - now()) / 60)::int AS minutes
         FROM pull_request`,
      );
      return rows[0];
    },
    change: (changes: Partial<HostedPull>) =>
      pulls.set("42/7", pullOf({ ...pulls.get("42/7"), ...changes })),
    list: async () => {
      await ageList(workspace);
      await reader.listRepositories();
    },
    read: async () => {
      await due();
      return readDuePullRequest(reader);
    },
    link: (projectId = team.id, url = web) =>
      newTask(workspace, workspace.admin, {
        projectId,
        title: "Ship the export",
        pullRequests: [{ url }],
      }),
    linkOf: async (task: Task, as: Credentials = workspace.admin) => {
      const sent = await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${task.id}?include=pullRequests`,
        { as },
      );
      expect(sent.status, sent.text).toBe(200);
      return TaskDetail.parse(sent.body).pullRequests?.[0];
    },
    updates: async (as: Credentials = workspace.admin) => {
      const sent = await send(
        workspace.app,
        "GET",
        "/api/v1/events?types=pull_request.updated&limit=500",
        { as },
      );
      expect(sent.status, sent.text).toBe(200);
      return (sent.body as { data: Event[] }).data.map(
        ({ taskId, projectId, subject, data }) => ({
          taskId,
          projectId,
          subject,
          data,
        }),
      );
    },
  };
}

type Setup = Awaited<ReturnType<typeof readerWithGitHub>>;

const permissionRequests = ({ hosted }: Setup) =>
  hosted.github.requests
    .filter(({ path }) => path.endsWith("/permission"))
    .map(({ path, grant }) => ({ path, grant }));

const detailsOf = async (setup: Setup, task: Task, as?: Credentials) =>
  (await setup.linkOf(task, as))?.details;

async function readOnce(setup: Setup) {
  const task = await setup.link();
  await setup.reader.listRepositories();
  expect(await readDuePullRequest(setup.reader)).toBe(true);
  return task;
}

function holdFirstPull({ hosted }: Setup, end = "/pulls/7") {
  const answer = hosted.github.answer;
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let held = false;
  hosted.github.answer = async (request) => {
    const answered = await answer(request);
    if (held || !request.path.endsWith(end)) return answered;
    held = true;
    arrived.resolve();
    await released.promise;
    return answered;
  };
  return { arrived: arrived.promise, release: () => released.resolve() };
}

async function ageListTo({ workspace }: Setup, minutes: number) {
  await workspace.pool.query(
    "UPDATE github_app SET listed_at = now() - make_interval(mins => $1)",
    [minutes],
  );
}

test("whoever can read the task reads the title, state, draft, review and checks that GitHub answers to a token for that one repository, and nothing else of the pull request is stored", async () => {
  const setup = await readerWithGitHub();
  const { workspace, team } = setup;
  setup.change({
    title: "Add CSV export",
    draft: true,
    requestedReviewers: 1,
    runs: [passed],
  });
  const member = await person(workspace, "mika");
  const outsider = await person(workspace, "omar");
  await setMember(workspace, team.key, member.id);

  const task = await setup.link();
  expect(await detailsOf(setup, task)).toBeNull();
  await setup.reader.listRepositories();
  expect(await readDuePullRequest(setup.reader)).toBe(true);

  expect(await detailsOf(setup, task, member.credentials)).toEqual({
    title: "Add CSV export",
    state: "open",
    draft: true,
    review: "requested",
    checks: "passing",
    readAt: expect.any(String),
  });
  const hidden = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${task.id}?include=pullRequests`,
    { as: outsider.credentials },
  );
  expect(hidden.status).toBe(404);
  expect(
    setup.hosted.github
      .tokenRequests()
      .map(({ body }) => Object(body).repository_ids),
  ).toEqual([undefined, [42]]);
  expect(setup.served.map(({ path, status }) => [path, status])).toEqual([
    ["/repos/acme/web/pulls/7", 200],
    ["/repos/acme/web/pulls/7/reviews?per_page=100", 200],
    [`/repos/acme/web/commits/${sha("a")}/check-runs?per_page=100`, 200],
    [`/repos/acme/web/commits/${sha("a")}/status`, 200],
  ]);
  const { rows } = await workspace.pool.query(
    "SELECT to_jsonb(pull_request)::text AS stored FROM pull_request",
  );
  expect(rows[0].stored).toContain("Add CSV export");
  expect(rows[0].stored).not.toMatch(/stays on GitHub|stays-on-github/);
});

test.each([
  ["no review and no check", {}, { review: "none", checks: "none" }],
  [
    "a requested review loses to an approval",
    { requestedReviewers: 1, reviews: [approved] },
    { review: "approved" },
  ],
  [
    "a reviewer's dismissed request for changes counts as no review and does not bring back their older approval",
    { reviews: [approved, { user: 1, state: "DISMISSED" }] },
    { review: "none" },
  ],
  [
    "one reviewer's request for changes wins over another's approval",
    { reviews: [{ user: 2, state: "CHANGES_REQUESTED" }, approved] },
    { review: "changesRequested" },
  ],
  [
    "a reviewer's newer approval replaces their request for changes, and a later comment changes nothing",
    {
      reviews: [
        { user: 1, state: "CHANGES_REQUESTED" },
        approved,
        { user: 1, state: "COMMENTED" },
      ],
    },
    { review: "approved" },
  ],
  [
    "an approval from outside the repository does not count",
    { reviews: [{ ...approved, association: "CONTRIBUTOR" }] },
    { review: "none" },
  ],
  [
    "100 reviews may not be all of them",
    { reviews: Array.from({ length: 100 }, () => approved) },
    { review: "none" },
  ],
  [
    "99 reviews are all of them",
    { reviews: Array.from({ length: 99 }, () => approved) },
    { review: "approved" },
  ],
  [
    "a failed run wins over a running and a passed one",
    {
      runs: [
        passed,
        { status: "in_progress", conclusion: null },
        { status: "completed", conclusion: "timed_out" },
      ],
    },
    { checks: "failing" },
  ],
  [
    "a running run wins over a passed one",
    { runs: [passed, { status: "queued", conclusion: null }] },
    { checks: "pending" },
  ],
  [
    "a skipped run alone is no check",
    { runs: [{ status: "completed", conclusion: "skipped" }] },
    { checks: "none" },
  ],
  [
    "a failed commit status wins over a passed run",
    { runs: [passed], status: { state: "failure", total_count: 2 } },
    { checks: "failing" },
  ],
  [
    "a pending commit status wins over a passed run",
    { runs: [passed], status: { state: "pending", total_count: 1 } },
    { checks: "pending" },
  ],
  [
    "a passed commit status counts without a run",
    { status: { state: "success", total_count: 1 } },
    { checks: "passing" },
  ],
  [
    "100 runs may not be all of them, so a passed commit status does not count either",
    {
      runs: Array.from({ length: 100 }, () => passed),
      status: { state: "success", total_count: 1 },
    },
    { checks: "none" },
  ],
  [
    "a merged pull request is merged, not closed",
    { state: "closed", merged: true, closedAt: "2026-12-01T10:00:00Z" },
    { state: "merged" },
  ],
  [
    "a title of 300 characters is cut to 256",
    { title: "t".repeat(300) },
    { title: "t".repeat(256) },
  ],
] as [string, Partial<HostedPull>, object][])(
  "%s",
  async (_name, hostedPull, expected) => {
    const setup = await readerWithGitHub();
    setup.change(hostedPull);

    const task = await readOnce(setup);

    expect(await detailsOf(setup, task)).toMatchObject(expected);
  },
);

test.each([
  ["CONTRIBUTOR", "write", "custom-role"],
  ["NONE", "admin", "admin"],
])(
  "an approval reported as %s counts with repository permission %s",
  async (association, permission, role_name) => {
    const setup = await readerWithGitHub();
    const { github } = setup.hosted;
    const answer = github.answer;
    github.answer = (request) =>
      request.path === permissionPath(1)
        ? { status: 200, body: { permission, role_name, user: { id: 1 } } }
        : answer(request);
    setup.change({
      reviews: [
        { user: 1, state: "CHANGES_REQUESTED", association },
        { ...approved, association },
        { user: 2, state: "COMMENTED", association },
      ],
    });

    const task = await readOnce(setup);

    expect(await detailsOf(setup, task)).toMatchObject({ review: "approved" });
    for (let pass = 0; pass < 2; pass += 1) {
      expect(await setup.read()).toBe(true);
      expect(await detailsOf(setup, task)).toMatchObject({
        review: "approved",
      });
    }
    expect(permissionRequests(setup)).toEqual([
      {
        path: permissionPath(1),
        grant: {
          repository_ids: [42],
          permissions: {
            metadata: "read",
            pull_requests: "read",
            checks: "read",
            statuses: "read",
          },
        },
      },
    ]);
  },
);

test.each([403, 404])(
  "read access and a permission lookup that answers %i leave the usual review and check results",
  async (status) => {
    const setup = await readerWithGitHub();
    const { github } = setup.hosted;
    const answer = github.answer;
    let refused = true;
    github.answer = (request) => {
      if (request.path === permissionPath(1)) {
        return {
          status: 200,
          body: { permission: "read", role_name: "triage", user: { id: 1 } },
        };
      }
      if (request.path === permissionPath(2)) {
        return refused
          ? { status }
          : {
              status: 200,
              body: {
                permission: "write",
                role_name: "maintain",
                user: { id: 2 },
              },
            };
      }
      return answer(request);
    };
    const task = await readOnce(setup);
    const reviews = [
      { ...approved, association: "CONTRIBUTOR" },
      { user: 2, state: "CHANGES_REQUESTED", association: "NONE" },
      { user: 2, state: "APPROVED", association: "NONE" },
    ];
    setup.change({
      title: "Add export options",
      requestedReviewers: 1,
      runs: [passed],
      reviews,
    });

    expect(await setup.read()).toBe(true);
    expect(await detailsOf(setup, task)).toMatchObject({
      title: "Add export options",
      review: "requested",
      checks: "passing",
    });
    refused = false;

    expect(await setup.read()).toBe(true);
    expect(await detailsOf(setup, task)).toMatchObject({ review: "requested" });
    expect(permissionRequests(setup).map(({ path }) => path)).toEqual([
      permissionPath(1),
      permissionPath(2),
    ]);

    setup.change({ reviews: [...reviews, { user: 2, state: "COMMENTED" }] });
    expect(await setup.read()).toBe(true);
    expect(await detailsOf(setup, task)).toMatchObject({ review: "approved" });
  },
);

test("a permission timeout preserves the decision and retries the same reviews without emitting an event", async () => {
  const setup = await readerWithGitHub();
  const { github } = setup.hosted;
  const answer = github.answer;
  github.answer = (request) => {
    if (request.path === permissionPath(2)) {
      return { status: 200, body: { permission: "write", user: { id: 2 } } };
    }
    if (request.path === permissionPath(3)) return { status: 404 };
    return answer(request);
  };
  const changes = { user: 2, state: "CHANGES_REQUESTED", association: "NONE" };
  setup.change({ reviews: [approved, changes] });
  const task = await readOnce(setup);
  const details = await detailsOf(setup, task);
  expect(details).toMatchObject({ review: "changesRequested" });
  const before = await setup.row();
  setup.change({
    reviews: [
      approved,
      changes,
      { user: 3, state: "APPROVED", association: "NONE" },
    ],
  });
  const as = setup.reader.github.as;
  const timedOut = vi.fn(
    async () => ({ kind: "failed", error: "timeout" }) as const,
  );
  const client = vi
    .spyOn(setup.reader.github, "as")
    .mockImplementation((app) => {
      const request = as(app);
      return Object.assign(
        (...args: Parameters<typeof request>) =>
          args[1].path === permissionPath(2) ? timedOut() : request(...args),
        { kept: request.kept },
      );
    });

  expect(await setup.read()).toBe(true);
  expect(timedOut).toHaveBeenCalledOnce();
  expect(permissionRequests(setup).map(({ path }) => path)).toEqual([
    permissionPath(2),
  ]);
  expect(await detailsOf(setup, task)).toEqual(details);
  expect(await setup.row()).toMatchObject({ etags: before.etags, minutes: 5 });
  expect(await setup.updates()).toEqual([]);
  client.mockRestore();

  expect(await setup.read()).toBe(true);
  expect(permissionRequests(setup).map(({ path }) => path)).toEqual([
    permissionPath(2),
    permissionPath(2),
    permissionPath(3),
  ]);
  expect(await detailsOf(setup, task)).toMatchObject({
    review: "changesRequested",
  });
  expect(await setup.updates()).toEqual([]);
});

test.each<FakeGitHubAnswer>([
  { status: 502 },
  { status: 403, headers: { "retry-after": "60" } },
])(
  "a failed permission read ($status) keeps the last successful read",
  async (failure) => {
    const setup = await readerWithGitHub();
    setup.change({ reviews: [approved] });
    const task = await readOnce(setup);
    const details = await detailsOf(setup, task);
    const { github } = setup.hosted;
    const answer = github.answer;
    github.answer = (request) =>
      request.path === permissionPath(2) ? failure : answer(request);
    setup.change({
      merged: true,
      state: "closed",
      reviews: [{ user: 2, state: "CHANGES_REQUESTED", association: "NONE" }],
    });

    expect(await setup.read()).toBe(true);
    expect(permissionRequests(setup)).toHaveLength(1);
    expect(await detailsOf(setup, task)).toEqual(details);
    expect(await setup.row()).toMatchObject({ minutes: 5 });
    expect(await setup.updates()).toEqual([]);
  },
);

test.each([
  [
    "a full page of ambiguous reviews",
    Array.from({ length: 100 }, () => ({ ...approved, association: "NONE" })),
  ],
  [
    "a dismissal of an earlier approval",
    [approved, { ...approved, association: "NONE", state: "DISMISSED" }],
  ],
] as const)(
  "%s leaves no decision and needs no permission lookup",
  async (_label, reviews) => {
    const setup = await readerWithGitHub();
    setup.change({ reviews: [...reviews] });
    const task = await readOnce(setup);

    expect(await detailsOf(setup, task)).toMatchObject({ review: "none" });
    expect(permissionRequests(setup)).toEqual([]);
  },
);

test("a reused login does not count another person's permission", async () => {
  const setup = await readerWithGitHub();
  const { github } = setup.hosted;
  const answer = github.answer;
  github.answer = (request) =>
    request.path === permissionPath(1)
      ? { status: 200, body: { permission: "write", user: { id: 2 } } }
      : answer(request);
  setup.change({ reviews: [{ ...approved, association: "NONE" }] });
  const task = await readOnce(setup);

  expect(await detailsOf(setup, task)).toMatchObject({ review: "none" });
  expect(permissionRequests(setup)).toHaveLength(1);
});

test.each([
  ["an open pull request is read again in 5 minutes", {}, 5],
  [
    "a pull request closed in the last 30 days is read again in a day",
    { state: "closed", closedAt: new Date().toISOString() },
    1440,
  ],
  [
    "a pull request closed more than 30 days ago is not read again",
    { state: "closed", closedAt: "2026-01-01T10:00:00Z" },
    null,
  ],
  [
    "a merged pull request is not read again",
    { state: "closed", merged: true, closedAt: new Date().toISOString() },
    null,
  ],
] as [string, Partial<HostedPull>, number | null][])(
  "%s",
  async (_name, hostedPull, minutes) => {
    const setup = await readerWithGitHub();
    setup.change(hostedPull);

    await readOnce(setup);

    expect(await setup.row()).toMatchObject({ minutes, claimed_until: null });
    expect(await readDuePullRequest(setup.reader)).toBe(false);
  },
);

test("the first read writes no event, a change writes one with the address, the four values and the old ones but no title, to the task's Team and its webhook, and a read without a change writes none", async () => {
  const setup = await readerWithGitHub();
  const { workspace, team } = setup;
  const member = await person(workspace, "mika");
  const outsider = await person(workspace, "omar");
  await setMember(workspace, team.key, member.id);
  const receiver = await startReceiver();
  await act(workspace, workspace.admin, "POST", "/api/v1/webhooks", {
    resource: "team",
    teamId: team.id,
    url: receiver.url,
    filter: { types: ["pull_request.updated"] },
  });
  const task = await readOnce(setup);
  expect(await setup.updates()).toEqual([]);

  setup.change({ title: "Renamed", reviews: [approved], runs: [passed] });
  expect(await setup.read()).toBe(true);
  expect(await setup.read()).toBe(true);

  const expected = {
    taskId: task.id,
    projectId: team.id,
    subject: { type: "task", id: task.id },
    data: {
      object: {
        url: web,
        state: "open",
        draft: false,
        review: "approved",
        checks: "passing",
      },
      previous: { review: "none", checks: "none" },
    },
  };
  expect(await setup.updates()).toEqual([expected]);
  expect(await setup.updates(member.credentials)).toEqual([expected]);
  expect(await setup.updates(outsider.credentials)).toEqual([]);
  await dispatchOnce(dispatcherFor(workspace));
  const [delivery] = await receiver.waitFor(1);
  expect(delivery?.headers["resolay-event-type"]).toBe("pull_request.updated");
  expect(JSON.parse(delivery?.body ?? "")).toMatchObject(expected);
  expect(delivery?.body).not.toContain("Renamed");

  setup.change({ title: "Renamed again" });
  expect(await setup.read()).toBe(true);
  expect(await setup.updates()).toHaveLength(1);
  expect(await detailsOf(setup, task)).toMatchObject({
    title: "Renamed again",
  });
});

test("a read sends the stored ETags, keeps the values of an unchanged answer beside a changed one, and asks for the checks of a new head commit without the old ETags", async () => {
  const setup = await readerWithGitHub();
  setup.change({ runs: [passed] });
  const task = await readOnce(setup);
  setup.served.length = 0;

  setup.change({ reviews: [approved] });
  expect(await setup.read()).toBe(true);

  expect(setup.served.map(({ status }) => status)).toEqual([
    304, 200, 304, 304,
  ]);
  expect(await detailsOf(setup, task)).toMatchObject({
    title: "Add export",
    review: "approved",
    checks: "passing",
  });
  setup.served.length = 0;

  setup.change({ head: sha("b") });
  expect(await setup.read()).toBe(true);

  expect(
    setup.served.map(({ status, etag }) => [status, etag !== undefined]),
  ).toEqual([
    [200, true],
    [304, true],
    [200, false],
    [200, false],
  ]);
});

test("details of a repository that the app lost go away with the next list, write no event, and come back only with a new read once the app has it again", async () => {
  const setup = await readerWithGitHub();
  const task = await readOnce(setup);
  const lost = setup.hosted.repositories.splice(0, 1);

  await setup.list();

  expect(await detailsOf(setup, task)).toBeNull();
  setup.change({ state: "closed", merged: true });
  expect(await setup.read()).toBe(false);
  expect(setup.served).toHaveLength(4);

  setup.hosted.repositories.push(...lost);
  await setup.list();
  expect(await detailsOf(setup, task)).toBeNull();
  expect(await setup.row()).toMatchObject({ soon: true });
  expect(await setup.read()).toBe(true);

  expect(await detailsOf(setup, task)).toMatchObject({ state: "merged" });
  expect(await setup.updates()).toEqual([]);
});

test("when no list arrives for 10 minutes the details are hidden and nothing is read, and they are back with the next list", async () => {
  const setup = await readerWithGitHub();
  const task = await readOnce(setup);
  const answer = setup.hosted.github.answer;
  setup.hosted.github.answer = () => ({ status: 503 });

  await ageListTo(setup, 9);
  await setup.reader.listRepositories();
  expect(await detailsOf(setup, task)).toMatchObject({ title: "Add export" });

  await ageListTo(setup, 11);
  await setup.reader.listRepositories();
  expect(await detailsOf(setup, task)).toBeNull();
  expect(await setup.read()).toBe(false);
  expect(setup.served).toHaveLength(4);

  setup.hosted.github.answer = answer;
  await setup.reader.listRepositories();
  expect(await detailsOf(setup, task)).toMatchObject({ title: "Add export" });
});

test("a read that ends after the list became 10 minutes old stores nothing and writes no event", async () => {
  const setup = await readerWithGitHub();
  const task = await readOnce(setup);
  setup.change({ state: "closed", merged: true });
  const held = holdFirstPull(setup);

  const reading = setup.read();
  settledBeforeTeardown(reading);
  await held.arrived;
  await ageListTo(setup, 11);
  held.release();

  expect(await reading).toBe(false);
  expect(await setup.updates()).toEqual([]);
  await ageListTo(setup, 1);
  expect(await detailsOf(setup, task)).toMatchObject({ state: "open" });
});

test("a refused token puts the read off by 5 minutes and ends its claim, and the details stay until the list is 10 minutes old", async () => {
  const setup = await readerWithGitHub();
  const task = await readOnce(setup);
  setup.hosted.github.revokeTokens();
  setup.hosted.github.tokenAnswer = () => ({ status: 401 });

  expect(await setup.read()).toBe(true);
  expect(await setup.row()).toMatchObject({ minutes: 5, claimed_until: null });
  expect(await readDuePullRequest(setup.reader)).toBe(false);
  await setup.list();

  expect(await detailsOf(setup, task)).toMatchObject({ title: "Add export" });
  await ageListTo(setup, 11);
  expect(await detailsOf(setup, task)).toBeNull();
});

test.each([403, 404])(
  "a pull request that answers %i loses its details and keeps its link, and is asked for again a day later",
  async (status) => {
    const setup = await readerWithGitHub();
    const task = await readOnce(setup);
    const answer = setup.hosted.github.answer;
    setup.hosted.github.answer = (request) =>
      request.path.endsWith("/pulls/7") ? { status } : answer(request);

    expect(await setup.read()).toBe(true);

    expect(await setup.linkOf(task)).toMatchObject({ url: web, details: null });
    expect(await setup.row()).toMatchObject({ minutes: 1440, etags: {} });

    setup.hosted.github.answer = answer;
    expect(await setup.read()).toBe(true);
    expect(await detailsOf(setup, task)).toMatchObject({ title: "Add export" });
    expect(await setup.updates()).toEqual([]);
  },
);

test("a link to a renamed repository keeps its address and is read under the new name after the redirect", async () => {
  const setup = await readerWithGitHub();
  const task = await readOnce(setup);
  Object.assign(Object(setup.hosted.repositories[0]), { name: "storefront" });
  setup.moved.add("acme/web");
  setup.change({ title: "Read after the rename" });
  await ageList(setup.workspace);

  expect(await setup.read()).toBe(true);
  expect(await detailsOf(setup, task)).toMatchObject({ title: "Add export" });
  expect(await setup.row()).toMatchObject({ minutes: 5, claimed_until: null });
  expect(await setup.read()).toBe(true);

  expect(setup.served.at(-1)?.path).toContain("/repos/acme/storefront/");
  expect(await setup.linkOf(task)).toMatchObject({
    url: web,
    repository: "acme/web",
    details: { title: "Read after the rename" },
  });
});

test("when another repository takes the name, the link shows no title of the old one and then the pull request of the new one", async () => {
  const setup = await readerWithGitHub();
  const task = await readOnce(setup);
  Object.assign(Object(setup.hosted.repositories[0]), { name: "legacy" });
  setup.hosted.repositories.push({
    id: 99,
    name: "web",
    private: true,
    owner: { login: "Acme" },
  });
  setup.pulls.set("99/7", pullOf({ title: "Of the new repository" }));

  await setup.list();

  expect(await detailsOf(setup, task)).toBeNull();
  expect(await setup.read()).toBe(true);
  expect(await detailsOf(setup, task)).toMatchObject({
    title: "Of the new repository",
  });
  expect(await setup.updates()).toEqual([]);
});

test("an answer about another repository than the listed one is dropped, and the list is read again", async () => {
  const setup = await readerWithGitHub();
  const task = await setup.link();
  await setup.reader.listRepositories();
  const answer = setup.hosted.github.answer;
  setup.hosted.github.answer = async (request) => {
    const answered = await answer(request);
    const base = { repo: { id: 99 } };
    return request.path.endsWith("/pulls/7")
      ? { ...answered, body: { ...Object(answered).body, base } }
      : answered;
  };
  await ageList(setup.workspace);

  expect(await readDuePullRequest(setup.reader)).toBe(true);

  expect(await detailsOf(setup, task)).toBeNull();
  expect(await setup.row()).toMatchObject({ minutes: 5, state: null });
  expect(setup.hosted.requestsTo("/installation/repositories")).toHaveLength(2);
});

test("a link that is added again starts without the old details and is read within 10 seconds, and a new title keeps them", async () => {
  const setup = await readerWithGitHub();
  const { workspace } = setup;
  const task = await readOnce(setup);
  const patch = (body: Record<string, unknown>) =>
    patchTask(workspace, workspace.admin, task.id, body);
  const { reads_wanted: wanted } = await setup.row();

  written(await patch({ pullRequests: [{ url: web, title: "Typed" }] }));
  expect(await detailsOf(setup, task)).toMatchObject({ title: "Add export" });
  expect(await readDuePullRequest(setup.reader)).toBe(false);

  written(await patch({ removePullRequests: [web] }));
  setup.change({ state: "closed", merged: true });
  written(await patch({ pullRequests: [{ url: web }] }));

  expect(await detailsOf(setup, task)).toBeNull();
  expect(await setup.row()).toMatchObject({
    reads_wanted: wanted + 1,
    reads_done: wanted,
    soon: true,
  });
  expect(await setup.read()).toBe(true);
  expect(await detailsOf(setup, task)).toMatchObject({ state: "merged" });
  expect(await setup.row()).toMatchObject({ reads_done: wanted + 1 });
  expect(await setup.updates()).toEqual([]);
});

test("a pull request without a link is not read", async () => {
  const setup = await readerWithGitHub();
  const { workspace } = setup;
  const task = await readOnce(setup);
  written(
    await patchTask(workspace, workspace.admin, task.id, {
      removePullRequests: [web],
    }),
  );

  expect(await setup.read()).toBe(false);

  expect(setup.served).toHaveLength(4);
});

test("a link that is added after a list is read before the next list", async () => {
  const setup = await readerWithGitHub();
  await setup.reader.listRepositories();
  const task = await setup.link();

  expect(await readDuePullRequest(setup.reader)).toBe(true);

  expect(await detailsOf(setup, task)).toMatchObject({ state: "open" });
  expect(setup.hosted.requestsTo("/installation/repositories")).toHaveLength(1);
});

test("two readers do not read the same pull request at once, and no transaction is open while GitHub answers", async () => {
  const setup = await readerWithGitHub();
  const task = await setup.link();
  await setup.reader.listRepositories();
  const held = holdFirstPull(setup);

  const first = readDuePullRequest(setup.reader);
  settledBeforeTeardown(first);
  await held.arrived;
  const second = await readDuePullRequest(setup.reader);
  const { rows } = await setup.workspace.pool.query(
    `SELECT count(*)::int AS open FROM pg_stat_activity
     WHERE datname = current_database() AND backend_type = 'client backend'
       AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`,
  );
  held.release();

  expect([await first, second]).toEqual([true, false]);
  expect(rows[0].open).toBe(0);
  expect(setup.served).toHaveLength(4);
  expect(await detailsOf(setup, task)).toMatchObject({ title: "Add export" });
});

test("a reader whose claim ended before it stores loses to the reader that claimed next", async () => {
  const setup = await readerWithGitHub();
  const task = await readOnce(setup);
  setup.change({ draft: true });
  const held = holdFirstPull(setup);

  const late = setup.read();
  settledBeforeTeardown(late);
  await held.arrived;
  await setup.workspace.pool.query(
    "UPDATE pull_request SET claimed_until = now() - interval '1 second'",
  );
  setup.change({ draft: false, state: "closed", merged: true });
  expect(await readDuePullRequest(setup.reader)).toBe(true);
  held.release();

  expect(await late).toBe(false);
  expect(await detailsOf(setup, task)).toMatchObject({
    state: "merged",
    draft: false,
  });
  expect(await setup.updates()).toHaveLength(1);
});

test("a hint that arrives during a read makes the pull request due again within 10 seconds, and the stored state covers only the hints from before the read", async () => {
  const setup = await readerWithGitHub();
  await readOnce(setup);
  const { reads_wanted: wanted } = await setup.row();
  const held = holdFirstPull(setup);

  const reading = setup.read();
  settledBeforeTeardown(reading);
  await held.arrived;
  await setup.workspace.pool.query(
    "UPDATE pull_request SET reads_wanted = reads_wanted + 1",
  );
  held.release();

  expect(await reading).toBe(true);
  expect(await setup.row()).toMatchObject({
    reads_wanted: wanted + 1,
    reads_done: wanted,
    soon: true,
  });
  expect(await setup.read()).toBe(true);
  expect(await setup.row()).toMatchObject({
    reads_done: wanted + 1,
    minutes: 5,
  });
});

test("a read waits for a task that is being moved and sends the event to the Team that the task is in then", async () => {
  const setup = await readerWithGitHub();
  const { workspace, team } = setup;
  const other = await createProject(workspace, workspace.admin, "OPS");
  const stayed = await person(workspace, "mika");
  const arrived = await person(workspace, "omar");
  await setMember(workspace, team.key, stayed.id);
  await setMember(workspace, other.key, arrived.id);
  const task = await readOnce(setup);
  setup.change({ draft: true });
  const held = holdFirstPull(setup);

  const reading = setup.read();
  settledBeforeTeardown(reading);
  await held.arrived;
  written(
    await patchTask(workspace, workspace.admin, task.id, {
      projectId: other.id,
    }),
  );
  const moving = await heldTransaction(workspace);
  await moving.query("SELECT id FROM task WHERE id = $1 FOR UPDATE", [task.id]);
  held.release();
  await untilWaitingOnALock(workspace, {
    waiters: [reading],
    blockedBy: moving.pid,
  });
  await moving.end("COMMIT");

  expect(await reading).toBe(true);
  expect(await setup.updates(arrived.credentials)).toMatchObject([
    { taskId: task.id, projectId: other.id },
  ]);
  expect(await setup.updates(stayed.credentials)).toEqual([]);
});

test("each Team gets events for its 50 oldest links, whatever another Team links", async () => {
  const setup = await readerWithGitHub();
  const { workspace, team } = setup;
  const other = await createProject(workspace, workspace.admin, "OPS");
  const oldest = await readOnce(setup);
  for (let count = 1; count <= 50; count += 1) await setup.link();
  const ofOther = await setup.link(other.id);
  const after = await lastSeq(workspace);

  setup.change({ draft: true });
  expect(await setup.read()).toBe(true);

  const events = await eventsAfter(workspace, after, "pull_request.updated");
  const of = (teamId: string) =>
    events.filter(({ projectId }) => projectId === teamId);
  expect(of(team.id)).toHaveLength(50);
  expect(of(team.id).map(({ taskId }) => taskId)).toContain(oldest.id);
  expect(of(other.id)).toMatchObject([{ taskId: ofOther.id }]);
});

const pullAt = (number: number) => `https://github.com/acme/web/pull/${number}`;

test("a first read that fails is put off by 5 minutes with its claim ended, so the link after it is read", async () => {
  const setup = await readerWithGitHub();
  setup.pulls.set("42/8", pullOf());
  setup.pulls.set("42/9", pullOf({ head: sha("b"), title: "Healthy" }));
  await setup.reader.listRepositories();
  await setup.link();
  await setup.link(setup.team.id, pullAt(8));
  const healthy = await setup.link(setup.team.id, pullAt(9));
  const answer = setup.hosted.github.answer;
  setup.hosted.github.answer = (request) =>
    request.path.includes(`${sha("a")}/check-runs`)
      ? { status: 502 }
      : answer(request);

  for (const _read of [7, 8, 9]) {
    expect(await readDuePullRequest(setup.reader)).toBe(true);
  }
  expect(await readDuePullRequest(setup.reader)).toBe(false);

  expect(await detailsOf(setup, healthy)).toMatchObject({ title: "Healthy" });
  const { rows } = await setup.workspace.pool.query(
    `SELECT number, state, claimed_until,
            round(extract(epoch FROM next_read_at - now()) / 60)::int AS minutes
     FROM pull_request ORDER BY number`,
  );
  const putOff = { state: null, claimed_until: null, minutes: 5 };
  expect(rows).toMatchObject([putOff, putOff, { number: 9, state: "open" }]);
});

test("with half of the hourly limit left no link is claimed, and the list still arrives, so the details stay", async () => {
  const setup = await readerWithGitHub();
  const task = await readOnce(setup);
  const answer = setup.hosted.github.answer;
  const half = {
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": "2500",
    "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 3600),
  };
  setup.hosted.github.answer = async (request) => {
    const answered = await answer(request);
    return { ...answered, headers: { ...answered.headers, ...half } };
  };

  await setup.list();
  expect(await setup.read()).toBe(false);
  expect(await setup.row()).toMatchObject({ claimed_until: null });
  expect(setup.served).toHaveLength(4);

  await ageListTo(setup, 11);
  expect(await detailsOf(setup, task)).toBeNull();
  await setup.reader.listRepositories();
  expect(setup.hosted.requestsTo("/installation/repositories")).toHaveLength(3);
  expect(await detailsOf(setup, task)).toMatchObject({ title: "Add export" });
});

const removals: [string, (setup: Setup) => Promise<unknown>][] = [
  [
    "a disconnect",
    ({ reader }) => reader.db.transaction((tx) => deleteGitHubApp(tx)),
  ],
  [
    "a list without the repository",
    (setup) => {
      setup.hosted.repositories.splice(0);
      return setup.list();
    },
  ],
];

const storedTitle = async ({ workspace }: Setup) =>
  (await workspace.pool.query("SELECT title FROM pull_request")).rows[0].title;

test.each(removals)(
  "a read that ends while %s is being stored waits for it, and then stores nothing and writes no event",
  async (_name, remove) => {
    const setup = await readerWithGitHub();
    const { workspace } = setup;
    const task = await readOnce(setup);
    setup.change({ state: "closed", merged: true });
    const held = holdFirstPull(setup, "/status");
    const reading = setup.read();
    settledBeforeTeardown(reading);
    await held.arrived;
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM github_repository FOR UPDATE");
    const removing = remove(setup);
    settledBeforeTeardown(removing);
    await untilWaitingOnALock(workspace, {
      waiters: [removing],
      blockedBy: gate.pid,
    });

    held.release();
    await untilWaitingOnALock(workspace, { waiters: [reading], atLeast: 2 });
    await gate.end("COMMIT");

    expect(await reading).toBe(false);
    await removing;
    expect(await setup.updates()).toEqual([]);
    expect(await detailsOf(setup, task)).toBeNull();
    expect(await storedTitle(setup)).toBeNull();
  },
);

test.each(removals)(
  "%s that starts while a read is being stored waits for it, and then deletes what the read stored",
  async (_name, remove) => {
    const setup = await readerWithGitHub();
    const { workspace } = setup;
    const task = await readOnce(setup);
    setup.change({ state: "closed", merged: true });
    const held = holdFirstPull(setup, "/status");
    const reading = setup.read();
    settledBeforeTeardown(reading);
    await held.arrived;
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT id FROM task WHERE id = $1 FOR UPDATE", [task.id]);
    held.release();
    await untilWaitingOnALock(workspace, {
      waiters: [reading],
      blockedBy: gate.pid,
    });
    const removing = remove(setup);
    settledBeforeTeardown(removing);
    await untilWaitingOnALock(workspace, { waiters: [removing], atLeast: 2 });

    await gate.end("COMMIT");

    expect(await reading).toBe(true);
    await removing;
    expect(await setup.updates()).toHaveLength(1);
    expect(await detailsOf(setup, task)).toBeNull();
    expect(await storedTitle(setup)).toBeNull();
  },
);

test("a claim whose 60 seconds have passed stores nothing", async () => {
  const setup = await readerWithGitHub();
  const { db, github } = setup.reader;
  const task = await setup.link();
  await setup.reader.listRepositories();
  const claimed = await claimPullRequest(db, github);
  const ended = new Date(Date.now() - 1000);
  await setup.workspace.pool.query(
    "UPDATE pull_request SET claimed_until = $1",
    [ended],
  );
  const row = { ...Object(claimed).row, claimedUntil: ended };
  const read = { title: "Late", state: "open" as const };

  const stored = await storeRead(db, row, read, null, await systemActor(db));

  expect(stored).toBe(false);
  expect(await detailsOf(setup, task)).toBeNull();
  expect(await storedTitle(setup)).toBeNull();
});

test("a repository that leaves the list ends the claim of a link that was never read", async () => {
  const setup = await readerWithGitHub();
  const task = await setup.link();
  await setup.reader.listRepositories();
  const held = holdFirstPull(setup);
  const reading = readDuePullRequest(setup.reader);
  settledBeforeTeardown(reading);
  await held.arrived;

  setup.hosted.repositories.splice(0);
  await setup.list();

  expect(await setup.row()).toMatchObject({ claimed_until: null });
  held.release();
  expect(await reading).toBe(false);
  expect(await detailsOf(setup, task)).toBeNull();
});

test("a link that answered 404 while its repository was away is due at once when the repository is on the list again", async () => {
  const setup = await readerWithGitHub();
  const task = await readOnce(setup);
  const lost = setup.hosted.repositories.splice(0, 1);
  expect(await setup.read()).toBe(true);
  expect(await setup.row()).toMatchObject({ minutes: 1440 });
  await setup.list();

  setup.hosted.repositories.push(...lost);
  await setup.list();

  expect(await setup.row()).toMatchObject({ soon: true });
  expect(await setup.read()).toBe(true);
  expect(await detailsOf(setup, task)).toMatchObject({ title: "Add export" });
});

test("a disconnect deletes the stored details and keeps the link with its typed title", async () => {
  const setup = await readerWithGitHub();
  const { workspace } = setup;
  const task = await readOnce(setup);
  const typed = { pullRequests: [{ url: web, title: "Typed" }] };
  written(await patchTask(workspace, workspace.admin, task.id, typed));

  await deleteGitHubApp(setup.reader.db);

  const { rows } = await workspace.pool.query(
    "SELECT to_jsonb(pull_request)::text AS stored FROM pull_request",
  );
  expect(rows[0].stored).not.toContain("Add export");
  expect(await setup.row()).toMatchObject({
    state: null,
    head_sha: null,
    etags: {},
    github_repository_id: null,
  });
  expect(await setup.linkOf(task)).toMatchObject({
    url: web,
    title: "Typed",
    details: null,
  });
});

test.each<[string, (setup: Setup) => Promise<unknown>]>([
  ["a list", (setup) => setup.reader.listRepositories()],
  [
    "a task that links both",
    ({ workspace, team }) =>
      newTask(workspace, workspace.admin, {
        projectId: team.id,
        title: "Ship both",
        pullRequests: [{ url: pullAt(8) }, { url: pullAt(9) }],
      }),
  ],
])(
  "%s changes two pull requests in the order of their IDs, whatever order they are stored in",
  async (_name, change) => {
    const setup = await readerWithGitHub();
    const { workspace } = setup;
    const [later, earlier] = [
      "ffffffff-ffff-7fff-8fff-ffffffffffff",
      "00000000-0000-7000-8000-000000000000",
    ];
    await workspace.pool.query(
      `INSERT INTO pull_request (id, owner, name, number)
       VALUES ($1, 'acme', 'web', 8), ($2, 'acme', 'web', 9)`,
      [later, earlier],
    );
    const lock = "SELECT FROM pull_request WHERE id = $1 FOR NO KEY UPDATE";
    const gate = await heldTransaction(workspace);
    await gate.query(lock, [earlier]);

    const changing = change(setup);
    settledBeforeTeardown(changing);
    await untilWaitingOnALock(workspace, {
      waiters: [changing],
      blockedBy: gate.pid,
    });

    await workspace.pool.query(`${lock} NOWAIT`, [later]);
    await gate.end("COMMIT");
    await changing;
  },
);

test("a store that fails writes the query to the log without the values it was sent", async () => {
  const setup = await readerWithGitHub();
  setup.change({ title: "A private title" });
  await setup.link();
  await setup.workspace.pool.query(
    "ALTER TABLE pull_request ADD CHECK (title IS NULL)",
  );
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  onTestFinished(() => stderr.mockRestore());
  const logged = () =>
    stderr.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith("github reader:"));

  const stop = startReader(setup.reader);
  await vi.waitFor(() => expect(logged()).not.toEqual([]), {
    timeout: 20_000,
    interval: 50,
  });
  await stop();

  expect(logged().join()).toContain("Failed query");
  expect(logged().join()).not.toContain("A private title");
});

test("the started reader asks for a list that failed again after one minute", async () => {
  const setup = await readerWithGitHub();
  setup.hosted.github.answer = () => ({ status: 503 });
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  onTestFinished(() => stderr.mockRestore());
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
  const asked = () => setup.hosted.requestsTo("/app/installations").length;

  const stop = startReader(setup.reader);
  onTestFinished(stop);
  await vi.waitFor(() => expect(asked()).toBe(1), { timeout: 20_000 });
  vi.setSystemTime(Date.now() + 61_000);

  await vi.waitFor(() => expect(asked()).toBe(2), { timeout: 20_000 });
});

test("the started reader reads the list and the due pull requests by itself until it is stopped", async () => {
  const setup = await readerWithGitHub();
  const task = await setup.link();

  const stop = startReader(setup.reader);

  await vi.waitFor(
    async () => expect(await detailsOf(setup, task)).toBeTruthy(),
    { timeout: 20_000, interval: 50 },
  );
  await stop();
  expect(await setup.read()).toBe(true);
});

const merge = {
  state: "closed",
  merged: true,
  closedAt: new Date(Date.now() + 86_400_000).toISOString(),
} as const;

async function setDefaultOnly(
  { workspace, team }: Setup,
  mergedDefaultOnly: boolean,
  pullRequestStatuses: Partial<PullRequestStatuses> = {},
) {
  const response = await send(
    workspace.app,
    "PATCH",
    `/api/v1/teams/${team.key}`,
    {
      as: workspace.admin,
      body: { mergedDefaultOnly, pullRequestStatuses },
    },
  );
  expect(response.status, response.text).toBe(200);
}

test.each([
  { only: false, target: "stack", defaultBranch: "main", moves: true },
  { only: true, target: "main", defaultBranch: "main", moves: true },
  { only: true, target: "Main", defaultBranch: "main", moves: false },
  { only: true, target: undefined, defaultBranch: "main", moves: false },
  { only: true, target: "main", defaultBranch: undefined, moves: false },
])(
  "the merge target after a retarget decides the status with only=$only, target=$target and default=$defaultBranch",
  async ({ only, target, defaultBranch, moves }) => {
    const setup = await readerWithGitHub();
    const { workspace, team, served } = setup;
    if (only) await setDefaultOnly(setup, true);
    setup.change({ target: "stack", defaultBranch: "main" });
    const task = await readOnce(setup);
    const seq = await lastSeq(workspace);
    setup.change({ ...merge, target, defaultBranch });
    await setup.read();
    const shown = await readTask(workspace, workspace.admin, task.id);
    expect(shown.statusId).toBe(
      moves
        ? team.pullRequestStatuses?.merged
        : team.pullRequestStatuses?.opened,
    );
    expect(served).toHaveLength(8);
    const response = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${task.id}?include=pullRequests`,
      { as: workspace.admin },
    );
    expect(response.body).toMatchObject({
      pullRequests: [{ details: { state: "merged" } }],
    });
    const changes = await eventsAfter(workspace, seq, "pull_request.updated");
    expect(changes).toMatchObject([{ data: { object: { state: "merged" } } }]);
    expect(
      JSON.stringify([response.body, changes, await setup.row()]),
    ).not.toMatch(/"stack"|"main"|mergedIntoDefault/i);
  },
);

test("the first merge target survives a 304 and a rename until a reopen or removal", async () => {
  const setup = await readerWithGitHub();
  setup.change({ target: "topic", defaultBranch: "main" });
  await readOnce(setup);
  setup.change(merge);
  await setup.read();
  expect((await setup.row()).merged_into_default).toBe(false);
  await setup.read();
  expect(setup.served.at(-4)?.status).toBe(304);
  expect((await setup.row()).merged_into_default).toBe(false);
  setup.change({ defaultBranch: "topic" });
  await setup.read();
  expect((await setup.row()).merged_into_default).toBe(false);
  setup.change({ state: "open", merged: false, closedAt: null });
  await setup.read();
  expect((await setup.row()).merged_into_default).toBeNull();
  setup.change(merge);
  await setup.read();
  expect((await setup.row()).merged_into_default).toBe(true);
  setup.pulls.clear();
  await setup.read();
  expect((await setup.row()).merged_into_default).toBeNull();
});

test("a held merge counts on the next read after the rule is turned off", async () => {
  const setup = await readerWithGitHub();
  const { workspace, team } = setup;
  const task = await readOnce(setup);
  const status = async () =>
    (await readTask(workspace, workspace.admin, task.id)).statusId;
  setup.change({ ...merge, target: "stack", defaultBranch: "main" });
  const gate = holdFirstPull(setup);
  const pending = setup.read();
  await gate.arrived;
  try {
    await setDefaultOnly(setup, true);
  } finally {
    gate.release();
  }
  await pending;
  expect(await status()).toBe(team.pullRequestStatuses?.opened);
  await setDefaultOnly(setup, false);
  expect(await status()).toBe(team.pullRequestStatuses?.opened);
  await setup.read();
  expect(await status()).toBe(team.pullRequestStatuses?.merged);
});

test("a held merge cannot move a manually advanced task backwards on a later read", async () => {
  const setup = await readerWithGitHub();
  const { workspace, team } = setup;
  const todo = (await projectStatuses(workspace, team.key)).find(
    ({ name }) => name === "Todo",
  );
  if (!todo) throw new Error("Missing Todo status");
  await setDefaultOnly(setup, true, { merged: todo.id });
  setup.change({ ...merge, target: "stack", defaultBranch: "main" });
  const task = await readOnce(setup);
  const statusId = team.pullRequestStatuses?.opened;
  written(await patchTask(workspace, workspace.admin, task.id, { statusId }));
  await setDefaultOnly(setup, false);
  await setup.read();
  expect((await readTask(workspace, workspace.admin, task.id)).statusId).toBe(
    statusId,
  );
});

test("a held merge leaves Review free to use the same status", async () => {
  const setup = await readerWithGitHub();
  const { workspace, team } = setup;
  const statusId = team.pullRequestStatuses?.merged;
  if (!statusId) throw new Error("Missing Merged status");
  await setDefaultOnly(setup, true, { review: statusId });
  setup.change({ ...merge, target: "stack", defaultBranch: "main" });
  const task = await readOnce(setup);
  const status = async () =>
    (await readTask(workspace, workspace.admin, task.id)).statusId;
  expect(await status()).toBe(task.statusId);
  setup.change(pullOf({ requestedReviewers: 1 }));
  await setup.read();
  expect(await status()).toBe(statusId);
});

test.each([false, true])(
  "removing the blocking link automatically rechecks a held merge, linked after its merge = %s",
  async (old) => {
    const setup = await readerWithGitHub();
    const { workspace, team } = setup;
    await setDefaultOnly(setup, true);
    const task = await newTask(workspace, workspace.admin, {
      projectId: team.id,
      title: "Two changes",
      pullRequests: [{ url: web }, { url: web.replace("/7", "/8") }],
    });
    await setup.reader.listRepositories();
    await workspace.pool.query(
      "UPDATE github_repository SET connected_at = now() - interval '1 hour'",
    );
    setup.change({
      ...merge,
      target: "stack",
      defaultBranch: "main",
      closedAt: old
        ? new Date(Date.now() - 60_000).toISOString()
        : merge.closedAt,
    });
    setup.pulls.set(
      "42/8",
      pullOf({
        ...merge,
        closedAt: new Date(Date.now() + 172_800_000).toISOString(),
        target: "main",
        defaultBranch: "main",
      }),
    );
    onTestFinished(startReader(setup.reader));
    await vi.waitFor(
      async () => {
        const { rowCount } = await workspace.pool.query(
          "SELECT FROM pull_request WHERE state = 'merged' AND next_read_at IS NULL",
        );
        expect(rowCount).toBe(2);
      },
      { timeout: 20_000, interval: 250 },
    );
    const status = async () =>
      (await readTask(workspace, workspace.admin, task.id)).statusId;
    expect(await status()).toBe(task.statusId);
    written(
      await patchTask(workspace, workspace.admin, task.id, {
        removePullRequests: [web],
      }),
    );
    await vi.waitFor(
      async () => expect(await status()).toBe(team.pullRequestStatuses?.merged),
      { timeout: 20_000, interval: 500 },
    );
    expect(
      setup.served
        .filter(({ path }) => path.endsWith("/pulls/8"))
        .map(({ status }) => status),
    ).toEqual([200, 304]);
  },
);

test("the reader asks only about pull requests with an active team link", async () => {
  const setup = await readerWithGitHub();
  const { workspace, team, link, list, read, served } = setup;
  await link();
  await list();
  await workspace.pool.query(
    "UPDATE project SET deleted_at=now(),deletion_deadline=now()+interval '30 days' WHERE id=$1",
    [team.id],
  );
  expect(await read()).toBe(false);
  expect(served).toEqual([]);
  const other = await createProject(workspace, workspace.admin, "SHOW");
  await link(other.id);
  const held = holdFirstPull(setup);
  const reading = read();
  settledBeforeTeardown(reading);
  try {
    await held.arrived;
    await workspace.pool.query(
      "UPDATE project SET deleted_at=now(),deletion_deadline=now()+interval '30 days' WHERE id=$1",
      [other.id],
    );
  } finally {
    held.release();
  }
  await reading;
  expect(served.map((request) => request.path)).toEqual([
    "/repos/acme/web/pulls/7",
  ]);
});
