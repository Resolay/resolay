import {
  type PullRequestLink,
  type Task,
  type TaskChanges,
  TaskDetail,
  Timeline,
} from "@resolay/schema";
import { beforeAll, describe, expect, test } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  joinAsOwner,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import {
  eventsAfter,
  eventsOfType,
  inEvents,
  lastSeq,
  listTasks,
  newTask,
  patchTask,
  person,
  postTask,
  readTask,
  refused,
  written,
} from "./task-fixtures.ts";

let workspace: Workspace;
let alice: { credentials: Credentials; id: string };
let bob: { credentials: Credentials; id: string };
let untouched: Task;
let projects = 0;
let numbers = 0;

beforeAll(async () => {
  workspace = await setUpWorkspace();
  alice = await person(workspace, "alice");
  bob = await person(workspace, "bob");
  untouched = await taskOf();
});

function address(repository = "acme/web"): string {
  numbers += 1;
  return `https://github.com/${repository}/pull/${numbers}`;
}

const numberOf = (url: string) => Number(url.split("/").at(-1));

async function taskOf(
  owner = alice,
  fields: Record<string, unknown> = {},
): Promise<Task> {
  projects += 1;
  const key = `PR${projects}`;
  const { id } = await createProject(workspace, owner.credentials, key);
  return newTask(workspace, owner.credentials, {
    projectId: id,
    title: "Export",
    ...fields,
  });
}

async function join(target: Task, actorId: string): Promise<void> {
  const [key = ""] = target.identifier.split("-");
  await setMember(workspace, key, actorId, "member", alice.credentials);
}

function patch(target: Task, body: Record<string, unknown>, as = alice) {
  return patchTask(workspace, as.credentials, target.id, body);
}

function readLinks(as: Credentials, ref: string): Promise<Sent> {
  return send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${ref}?include=pullRequests`,
    { as },
  );
}

async function linksOf(target: Task, as = alice): Promise<PullRequestLink[]> {
  const sent = await readLinks(as.credentials, target.id);
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  const detail = TaskDetail.parse(sent.body);
  expect(detail.pullRequestCount).toBe(detail.pullRequests?.length);
  expect((sent.body as TaskDetail).pullRequests).toEqual(detail.pullRequests);
  return detail.pullRequests ?? [];
}

async function linkHistory(
  target: Task,
  as = alice,
): Promise<{ actorId: string; pullRequest: TaskChanges["pullRequest"] }[]> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${target.id}/timeline`,
    { as: as.credentials },
  );
  expect(sent.status).toBe(200);
  return Timeline.parse(sent.body).data.flatMap((item) =>
    item.kind === "change" && item.change.changes.pullRequest
      ? [
          {
            actorId: item.change.actorId,
            pullRequest: item.change.changes.pullRequest,
          },
        ]
      : [],
  );
}

function taskEvents(from: number) {
  return eventsAfter(
    workspace,
    from,
    "task.*,dependency.*,comment.*",
    alice.credentials,
  );
}

describe("pull request addresses", () => {
  test.each([
    ["https://github.com/Acme/Web/pull/128", "acme/web", 128],
    ["https://github.com/acme/web/pull/128/files", "acme/web", 128],
    ["https://github.com/acme/web/pull/128?diff=split#r1", "acme/web", 128],
    ["https://github.com/a-b/Web.JS_2/pull/7#top", "a-b/web.js_2", 7],
    ["https://github.com/Octo_corp/.github/pull/3", "octo_corp/.github", 3],
  ])(
    "%s is stored in lower case without what follows the number",
    async (given, repository, number) => {
      const target = await taskOf();
      written(await patch(target, { pullRequests: [{ url: given }] }));
      expect(await linksOf(target)).toMatchObject([
        {
          url: `https://github.com/${repository}/pull/${number}`,
          repository,
          number,
        },
      ]);
      expect(await linkHistory(target)).toMatchObject([
        {
          pullRequest: {
            from: null,
            to: `https://github.com/${repository}/pull/${number}`,
          },
        },
      ]);
      written(await patch(target, { removePullRequests: [given] }));
      expect(await linksOf(target)).toEqual([]);
    },
  );

  test.each([
    "http://github.com/acme/web/pull/128",
    "HTTPS://GITHUB.COM/acme/web/pull/128",
    "https://gitlab.com/acme/web/pull/128",
    "https://www.github.com/acme/web/pull/128",
    "https://github.com.example.org/acme/web/pull/128",
    "https://github.com@example.org/acme/web/pull/128",
    "https://example.org/https://github.com/acme/web/pull/128",
    "https://github.com:443/acme/web/pull/128",
    "//github.com/acme/web/pull/128",
    "github.com/acme/web/pull/128",
    "acme/web#128",
    "https://github.com/acme/web/issues/128",
    "https://github.com/acme/web/pulls",
    "https://github.com/acme/pull/128",
    "https://github.com/acme/web/extra/pull/128",
    "https://github.com/-acme/web/pull/128",
    "https://github.com/acme-/web/pull/128",
    "https://github.com/acme/./pull/128",
    "https://github.com/acme/../pull/128",
    "https://github.com/acme/web.git/pull/128",
    "https://github.com/acme/Web.GIT/pull/128",
    "https://github.com/acme/web/pull/0",
    "https://github.com/acme/web/pull/128abc",
    "https://github.com/acme/web/pull/1280000000",
    " https://github.com/acme/web/pull/128",
    "https://github.com/acme/web/pull/128\nhttps://github.com/acme/web/pull/129",
  ])("%j is refused whole, to link and to unlink", async (given) => {
    const target = untouched;
    const kept = address();
    const from = await lastSeq(workspace);
    refused(
      await patch(target, {
        title: "Renamed",
        pullRequests: [{ url: kept }, { url: given }],
      }),
      "validation",
    );
    refused(await patch(target, { removePullRequests: [given] }), "validation");
    refused(
      await postTask(workspace, alice.credentials, {
        projectId: target.projectId,
        title: "With a link",
        pullRequests: [{ url: given }],
      }),
      "validation",
    );
    expect(await readTask(workspace, alice.credentials, target.id)).toEqual(
      target,
    );
    expect(await taskEvents(from)).toEqual([]);
  });
});

describe("pull request links on a task", () => {
  test("a task without links answers a count of zero and an empty list", async () => {
    const target = await taskOf();
    expect(target.pullRequestCount).toBe(0);
    expect(await linksOf(target)).toEqual([]);
    const plain = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${target.id}`,
      { as: alice.credentials },
    );
    expect(plain.body).not.toHaveProperty("pullRequests");
  });

  test("each page of a list counts the links of its own tasks, and a person without access to the team gets neither the tasks nor their counts", async () => {
    const none = await taskOf();
    const [key] = none.identifier.split("-");
    const more = (title: string, count: number) =>
      newTask(workspace, alice.credentials, {
        projectId: none.projectId,
        title,
        pullRequests: Array.from({ length: count }, () => ({ url: address() })),
      });
    const two = await more("Two", 2);
    const one = await more("One", 1);
    const counts = (listed: Task[]) =>
      listed.map(({ id, pullRequestCount }) => [id, pullRequestCount]);
    const query = `project=${key}&sort=createdAt&limit=2`;
    const first = await listTasks(workspace, alice.credentials, query);
    expect(counts(first.data)).toEqual([
      [none.id, 0],
      [two.id, 2],
    ]);
    const second = await listTasks(
      workspace,
      alice.credentials,
      `${query}&cursor=${first.nextCursor}`,
    );
    expect(counts(second.data)).toEqual([[one.id, 1]]);
    expect(second.nextCursor).toBeNull();
    const refusedToBob = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks?project=${key}`,
      { as: bob.credentials },
    );
    expect(refusedToBob.status).toBe(404);
    const seenByBob = await listTasks(workspace, bob.credentials, "limit=200");
    const ids = seenByBob.data.map(({ id }) => id);
    for (const { id } of [none, two, one]) expect(ids).not.toContain(id);
  });

  test("one write that changes a field and links answers one task.updated with the live links, one history entry for the field and one for each link", async () => {
    const target = await taskOf();
    const [first, second] = [address(), address("acme/api")];
    const from = await lastSeq(workspace);
    const sent = await patch(target, {
      title: "Export as CSV",
      pullRequests: [
        { url: first, title: "  Add the exporter  " },
        { url: second },
      ],
    });
    const result = written(sent);
    expect(result.task).toMatchObject({
      title: "Export as CSV",
      pullRequestCount: 2,
      version: target.version + 1,
    });
    expect(sent.headers.get("etag")).toBe(`"${target.version + 1}"`);
    expect(result.change?.change.changes).toEqual({
      title: { from: "Export", to: "Export as CSV" },
    });
    expect(await readTask(workspace, alice.credentials, target.id)).toEqual(
      result.task,
    );
    expect(await linksOf(target)).toEqual([
      {
        url: second,
        repository: "acme/api",
        number: numberOf(second),
        title: null,
        addedById: alice.id,
        addedAt: result.task.updatedAt,
        details: null,
        automatic: false,
        kind: "closes",
      },
      {
        url: first,
        repository: "acme/web",
        number: numberOf(first),
        title: "Add the exporter",
        addedById: alice.id,
        addedAt: result.task.updatedAt,
        details: null,
        automatic: false,
        kind: "closes",
      },
    ]);
    expect(await linkHistory(target)).toEqual([
      { actorId: alice.id, pullRequest: { from: null, to: first } },
      { actorId: alice.id, pullRequest: { from: null, to: second } },
    ]);
    const events = await taskEvents(from);
    expect(events.map((event) => event.type)).toEqual(["task.updated"]);
    const [updated] = eventsOfType(events, "task.updated");
    expect(updated?.data.object).toEqual(inEvents(result.task));
    expect(updated?.data.previous).toEqual({
      title: "Export",
      pullRequestCount: 0,
    });
    expect(updated?.data.pullRequests).toEqual([
      { url: second, title: null },
      { url: first, title: "Add the exporter" },
    ]);
  });

  test("creating a task with links sends task.created alone, with the links", async () => {
    const { projectId } = await taskOf();
    const linked = address();
    const from = await lastSeq(workspace);
    const result = written(
      await postTask(workspace, alice.credentials, {
        projectId,
        title: "Import",
        pullRequests: [{ url: linked, title: "Importer" }, { url: linked }],
      }),
      201,
    );
    expect(result.task).toMatchObject({ pullRequestCount: 1, version: 1 });
    expect(result.change?.change.changes.title).toEqual({
      from: null,
      to: "Import",
    });
    expect(await linksOf(result.task)).toMatchObject([
      { url: linked, title: "Importer", addedById: alice.id },
    ]);
    expect(await linkHistory(result.task)).toEqual([
      { actorId: alice.id, pullRequest: { from: null, to: linked } },
    ]);
    const events = await taskEvents(from);
    expect(events.map((event) => event.type)).toEqual(["task.created"]);
    expect(eventsOfType(events, "task.created")[0]?.data).toMatchObject({
      object: { pullRequestCount: 1 },
      pullRequests: [{ url: linked, title: "Importer" }],
    });
  });

  test("a write without link fields sends no pullRequests in its event", async () => {
    const target = await taskOf(alice, { pullRequests: [{ url: address() }] });
    const from = await lastSeq(workspace);
    written(await patch(target, { title: "Renamed" }));
    const [updated] = eventsOfType(await taskEvents(from), "task.updated");
    expect(updated?.data.object.pullRequestCount).toBe(1);
    expect(updated?.data).not.toHaveProperty("pullRequests");
    expect(updated?.data.previous).toEqual({ title: "Export" });
  });

  test("linking a linked address again, without a title or ending with the title it has, and unlinking an address that is not linked change nothing", async () => {
    const linked = address();
    const target = await taskOf(alice, {
      pullRequests: [{ url: linked, title: "Exporter" }],
    });
    const before = {
      links: await linksOf(target),
      history: await linkHistory(target),
    };
    const from = await lastSeq(workspace);
    for (const body of [
      { pullRequests: [{ url: linked }] },
      { pullRequests: [{ url: `${linked}/files`, title: "Exporter" }] },
      {
        pullRequests: [
          { url: linked, title: "CSV" },
          { url: linked, title: "Exporter" },
        ],
      },
      { removePullRequests: [address(), address("other/repo")] },
      { pullRequests: [], removePullRequests: [] },
    ]) {
      const sent = await patch(target, body);
      const result = written(sent);
      expect(result).toEqual({ task: target, change: null });
      expect(sent.headers.get("etag")).toBe(`"${target.version}"`);
    }
    expect(await taskEvents(from)).toEqual([]);
    expect({
      links: await linksOf(target),
      history: await linkHistory(target),
    }).toEqual(before);
  });

  test("a new title replaces the title: the version and one event move, the count in previous and the history do not", async () => {
    const linked = address();
    const target = await taskOf(alice, {
      pullRequests: [{ url: linked, title: "Exporter" }],
    });
    const [before] = await linksOf(target);
    const from = await lastSeq(workspace);
    const result = written(
      await patch(target, { pullRequests: [{ url: linked, title: "CSV" }] }),
    );
    expect(result.change).toBeNull();
    expect(result.task).toMatchObject({
      pullRequestCount: 1,
      version: target.version + 1,
    });
    expect(await linksOf(target)).toEqual([{ ...before, title: "CSV" }]);
    expect(await linkHistory(target)).toHaveLength(1);
    const events = await taskEvents(from);
    expect(events.map((event) => event.type)).toEqual(["task.updated"]);
    const [updated] = eventsOfType(events, "task.updated");
    expect(updated?.data.previous).toEqual({});
    expect(updated?.data.pullRequests).toEqual([{ url: linked, title: "CSV" }]);
  });

  test("removals apply first, and a write that unlinks one and links another keeps the count out of previous", async () => {
    const [old, next] = [address(), address()];
    const target = await taskOf(alice, { pullRequests: [{ url: old }] });
    const from = await lastSeq(workspace);
    const result = written(
      await patch(target, {
        pullRequests: [{ url: next }],
        removePullRequests: [old],
      }),
    );
    expect(result.task.pullRequestCount).toBe(1);
    expect(await linksOf(target)).toMatchObject([{ url: next }]);
    expect((await linkHistory(target)).slice(1)).toEqual([
      { actorId: alice.id, pullRequest: { from: old, to: null } },
      { actorId: alice.id, pullRequest: { from: null, to: next } },
    ]);
    const [updated] = eventsOfType(await taskEvents(from), "task.updated");
    expect(updated?.data.previous).toEqual({});
    expect(updated?.data.pullRequests).toEqual([{ url: next, title: null }]);
  });

  test("a link added again after its removal is a new link: who added it and when are new, and the earlier title is gone", async () => {
    const linked = address();
    const target = await taskOf();
    await join(target, bob.id);
    written(
      await patch(target, { pullRequests: [{ url: linked, title: "Old" }] }),
    );
    const [first] = await linksOf(target);
    const from = await lastSeq(workspace);
    const removed = written(
      await patch(target, { removePullRequests: [linked] }, bob),
    );
    expect(removed.task.pullRequestCount).toBe(0);
    expect(await linksOf(target)).toEqual([]);
    const { rowCount } = await workspace.pool.query(
      "SELECT FROM task_pull_request WHERE task_id = $1",
      [target.id],
    );
    expect(rowCount).toBe(0);
    const [gone] = eventsOfType(await taskEvents(from), "task.updated");
    expect(gone?.data.previous).toEqual({ pullRequestCount: 1 });
    expect(gone?.data.pullRequests).toEqual([]);

    const again = written(
      await patch(target, { pullRequests: [{ url: linked }] }, bob),
    );
    expect(await linksOf(target)).toEqual([
      {
        ...first,
        title: null,
        addedById: bob.id,
        addedAt: again.task.updatedAt,
      },
    ]);
    expect(Date.parse(again.task.updatedAt)).toBeGreaterThanOrEqual(
      Date.parse(first?.addedAt ?? ""),
    );
    expect(await linkHistory(target)).toEqual([
      { actorId: alice.id, pullRequest: { from: null, to: linked } },
      { actorId: bob.id, pullRequest: { from: linked, to: null } },
      { actorId: bob.id, pullRequest: { from: null, to: linked } },
    ]);
  });

  test("unlinking and linking the same linked address in one write makes it a new link", async () => {
    const linked = address();
    const target = await taskOf(alice, {
      pullRequests: [{ url: linked, title: "Old" }],
    });
    const result = written(
      await patch(target, {
        removePullRequests: [linked],
        pullRequests: [{ url: linked }],
      }),
    );
    expect(await linksOf(target)).toMatchObject([
      { url: linked, title: null, addedAt: result.task.updatedAt },
    ]);
    expect(await linkHistory(target)).toHaveLength(3);
  });

  test("a task links at most 20 pull requests, counted after the removals, and a refused write changes nothing", async () => {
    const twenty = Array.from({ length: 20 }, () => ({ url: address() }));
    const target = await taskOf(alice, { pullRequests: twenty });
    expect(target.pullRequestCount).toBe(20);
    const before = await readTask(workspace, alice.credentials, target.id);
    const from = await lastSeq(workspace);
    refused(
      await patch(target, {
        title: "Renamed",
        pullRequests: [{ url: address() }],
      }),
      "too-many-pull-requests",
    );
    refused(
      await postTask(workspace, alice.credentials, {
        projectId: target.projectId,
        title: "Too many",
        pullRequests: [...twenty, { url: address() }],
      }),
      "validation",
    );
    refused(
      await patch(target, {
        removePullRequests: Array.from({ length: 21 }, () => address()),
      }),
      "validation",
    );
    expect(await readTask(workspace, alice.credentials, target.id)).toEqual(
      before,
    );
    expect(await taskEvents(from)).toEqual([]);
    expect(await linkHistory(target)).toHaveLength(20);

    const replacement = address();
    const swapped = written(
      await patch(target, {
        pullRequests: [{ url: replacement }, twenty[1]],
        removePullRequests: [twenty[0]?.url],
      }),
    );
    expect(swapped.task.pullRequestCount).toBe(20);
    expect((await linksOf(target)).at(-1)?.url).toBe(replacement);
  });

  test("the title in a link is 1 to 256 characters", async () => {
    const target = await taskOf();
    const url = address();
    for (const title of ["", "   ", "x".repeat(257), null]) {
      refused(
        await patch(target, { pullRequests: [{ url, title }] }),
        "validation",
      );
    }
    refused(
      await patch(target, { pullRequests: [{ url, extra: true }] }),
      "validation",
    );
    written(
      await patch(target, { pullRequests: [{ url, title: "x".repeat(256) }] }),
    );
    expect((await linksOf(target))[0]?.title).toHaveLength(256);
  });

  test("links stay on a task that moves to another team, with one event for the move and the link", async () => {
    const kept = address();
    const target = await taskOf(alice, { pullRequests: [{ url: kept }] });
    const destination = await taskOf();
    const added = address();
    const from = await lastSeq(workspace);
    const moved = written(
      await patch(target, {
        projectId: destination.projectId,
        pullRequests: [{ url: added }],
      }),
    );
    expect(moved.task).toMatchObject({
      projectId: destination.projectId,
      pullRequestCount: 2,
    });
    expect((await linksOf(target)).map((link) => link.url)).toEqual([
      kept,
      added,
    ]);
    expect((await taskEvents(from)).map((event) => event.type)).toEqual([
      "task.updated",
    ]);
  });
});

describe("the same pull request on tasks of different teams", () => {
  test("each task answers its own link: the title, who added it and when never come from another task, and no answer names the shared row", async () => {
    const hidden = await taskOf(bob);
    written(
      await patch(
        hidden,
        {
          pullRequests: [
            { url: "https://github.com/Secret/Plans/pull/9", title: "Layoffs" },
          ],
        },
        bob,
      ),
    );
    const target = await taskOf();
    const from = await lastSeq(workspace);
    const sent = await patch(target, {
      pullRequests: [{ url: "https://github.com/secret/plans/pull/9/files" }],
    });
    const result = written(sent);
    expect(result.task).toMatchObject({
      pullRequestCount: 1,
      version: target.version + 1,
    });
    const read = await readLinks(alice.credentials, target.id);
    expect(TaskDetail.parse(read.body).pullRequests).toEqual([
      {
        url: "https://github.com/secret/plans/pull/9",
        repository: "secret/plans",
        number: 9,
        title: null,
        addedById: alice.id,
        addedAt: result.task.updatedAt,
        details: null,
        automatic: false,
        kind: "closes",
      },
    ]);
    const { rows } = await workspace.pool.query<{ id: string }>(
      "SELECT id FROM pull_request WHERE owner = 'secret'",
    );
    expect(rows).toHaveLength(1);
    const events = await taskEvents(from);
    const answers = JSON.stringify([
      sent.body,
      read.body,
      await linkHistory(target),
      events,
    ]);
    expect(answers).not.toContain("Layoffs");
    expect(answers).not.toContain(bob.id);
    expect(answers).not.toContain(rows[0]?.id);
    expect(events).toHaveLength(1);

    written(
      await patch(target, {
        pullRequests: [
          { url: "https://github.com/secret/plans/pull/9", title: "Mine" },
        ],
      }),
    );
    expect(await linksOf(hidden, bob)).toMatchObject([
      { title: "Layoffs", addedById: bob.id },
    ]);
    written(
      await patch(target, {
        removePullRequests: ["https://github.com/secret/plans/pull/9"],
      }),
    );
    expect(await linksOf(hidden, bob)).toHaveLength(1);
    expect(await linkHistory(hidden, bob)).toHaveLength(1);
    expect(
      (await readTask(workspace, bob.credentials, hidden.id)).version,
    ).toBe(hidden.version + 1);
  });

  test("the limit counts the links of the one task only", async () => {
    const shared = Array.from({ length: 20 }, () => ({ url: address() }));
    await taskOf(bob, { pullRequests: shared });
    const target = await taskOf(alice, { pullRequests: shared });
    expect(target.pullRequestCount).toBe(20);
    refused(
      await patch(target, { pullRequests: [{ url: address() }] }),
      "too-many-pull-requests",
    );
  });
});

describe("who may read and change links", () => {
  test("a member, an agent in the team and a joined workspace owner link and unlink; a read-only key reads only; someone outside the team finds no task", async () => {
    const linked = address();
    const target = await taskOf(alice, { pullRequests: [{ url: linked }] });
    await joinAsOwner(workspace, `PR${projects}`);
    const agent = await addAgent(workspace, `linker${projects}`);
    await join(target, agent.id);
    const asAgent = await agentToken(workspace, agent);
    const readOnlyKey = await personalToken(workspace, alice.credentials, [
      "read",
    ]);
    const body = () => ({ pullRequests: [{ url: address() }] });

    for (const [as, id] of [
      [alice.credentials, alice.id],
      [asAgent, agent.id],
      [workspace.admin, undefined],
    ] as const) {
      const added = body();
      written(await patchTask(workspace, as, target.id, added));
      const links = TaskDetail.parse(
        (await readLinks(as, target.id)).body,
      ).pullRequests;
      expect(links?.at(-1)).toMatchObject({
        url: added.pullRequests[0]?.url,
        ...(id && { addedById: id }),
      });
      written(
        await patchTask(workspace, as, target.id, {
          removePullRequests: [added.pullRequests[0]?.url],
        }),
      );
    }

    const readOnlyAgent = await agentToken(workspace, agent, ["read"]);
    for (const as of [readOnlyAgent, readOnlyKey]) {
      const read = await readLinks(as, target.id);
      expect(TaskDetail.parse(read.body).pullRequests).toMatchObject([
        { url: linked },
      ]);
      for (const refusedBody of [body(), { removePullRequests: [linked] }]) {
        refused(
          await patchTask(workspace, as, target.id, refusedBody),
          "forbidden",
        );
      }
    }

    const before = await readTask(workspace, alice.credentials, target.id);
    for (const as of [
      bob.credentials,
      await personalToken(workspace, bob.credentials, ["read", "tasks:write"]),
    ]) {
      refused(await readLinks(as, target.id), "not-found");
      refused(await patchTask(workspace, as, target.id, body()), "not-found");
      refused(
        await patchTask(workspace, as, target.id, {
          removePullRequests: [linked],
        }),
        "not-found",
      );
    }
    const anonymous = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${target.id}?include=pullRequests`,
    );
    expect(anonymous.status).toBe(401);
    expect(await readTask(workspace, alice.credentials, target.id)).toEqual(
      before,
    );
    expect(await linksOf(target)).toMatchObject([{ url: linked }]);
  });
});

describe("events stored before the count existed", () => {
  test("a stored event without the count answers a count of zero, and its previous values answer none", async () => {
    const target = await taskOf();
    const from = await lastSeq(workspace);
    written(await patch(target, { pullRequests: [{ url: address() }] }));
    written(await patch(target, { title: "Renamed" }));
    const stripped = await workspace.pool.query(
      "UPDATE event SET data = data #- '{object,pullRequestCount}' #- '{previous,pullRequestCount}' #- '{pullRequests}' WHERE seq > $1",
      [from],
    );
    expect(stripped.rowCount).toBe(2);
    const events = eventsOfType(await taskEvents(from), "task.updated");
    expect(events.map((event) => event.data.object.pullRequestCount)).toEqual([
      0, 0,
    ]);
    expect(events.map((event) => event.data.previous)).toEqual([
      {},
      { title: "Export" },
    ]);
    for (const event of events) {
      expect(event.data).not.toHaveProperty("pullRequests");
    }
  });

  test("a stored hand-off context without the count answers without it", async () => {
    const target = await taskOf();
    const agent = await addAgent(workspace, `holder${projects}`);
    await join(target, agent.id);
    const from = await lastSeq(workspace);
    written(await patch(target, { delegateId: agent.id }));
    const stripped = await workspace.pool.query(
      "UPDATE event SET data = data #- '{context,task,pullRequestCount}' WHERE seq > $1 AND type = 'task.delegated'",
      [from],
    );
    expect(stripped.rowCount).toBe(1);
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/events?after=${from}&types=task.delegated`,
      { as: alice.credentials },
    );
    const [delegated] = (
      sent.body as { data: { data: { context: { task: object } } }[] }
    ).data;
    expect(delegated?.data.context.task).toMatchObject({ id: target.id });
    expect(delegated?.data.context.task).not.toHaveProperty("pullRequestCount");
  });
});

describe("writes at the same time", () => {
  test("two people who link the same pull request to one task at once make one link, one history entry and one event", async () => {
    const target = await taskOf();
    await join(target, bob.id);
    const linked = address();
    await taskOf(bob, { pullRequests: [{ url: linked }] });
    const from = await lastSeq(workspace);
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT id FROM task WHERE id = $1 FOR UPDATE", [
      target.id,
    ]);
    const [first, second] = await runInLockOrder(
      workspace,
      gate,
      () => patch(target, { pullRequests: [{ url: linked }] }),
      () => patch(target, { pullRequests: [{ url: linked }] }, bob),
    );
    expect(written(first).task).toMatchObject({
      pullRequestCount: 1,
      version: target.version + 1,
    });
    expect(written(second)).toEqual({
      task: written(first).task,
      change: null,
    });
    expect(await linksOf(target)).toMatchObject([
      { url: linked, addedById: alice.id },
    ]);
    expect(await linkHistory(target)).toEqual([
      { actorId: alice.id, pullRequest: { from: null, to: linked } },
    ]);
    expect((await taskEvents(from)).map((event) => event.type)).toEqual([
      "task.updated",
    ]);
  });

  test("an unlink that waits behind the first link of an address removes that link, in a write that also links another", async () => {
    const target = await taskOf();
    await join(target, bob.id);
    const [linked, next] = [address(), address()];
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT id FROM task WHERE id = $1 FOR UPDATE", [
      target.id,
    ]);
    const [first, second] = await runInLockOrder(
      workspace,
      gate,
      () => patch(target, { pullRequests: [{ url: linked }] }),
      () =>
        patch(
          target,
          { removePullRequests: [linked], pullRequests: [{ url: next }] },
          bob,
        ),
    );
    written(first);
    expect(written(second).task.pullRequestCount).toBe(1);
    expect(await linksOf(target)).toMatchObject([
      { url: next, addedById: bob.id },
    ]);
    expect(await linkHistory(target)).toEqual([
      { actorId: alice.id, pullRequest: { from: null, to: linked } },
      { actorId: bob.id, pullRequest: { from: linked, to: null } },
      { actorId: bob.id, pullRequest: { from: null, to: next } },
    ]);
  });

  test("two writes that link the same new pull requests in opposite order both finish, because each stores them in address order", async () => {
    const [one, two] = [await taskOf(), await taskOf()];
    const [early, late] = [address("acme/alpha"), address("acme/zeta")];
    const gate = await heldTransaction(workspace);
    await gate.query(
      "INSERT INTO pull_request (owner, name, number) VALUES ('acme', 'zeta', $1)",
      [numbers],
    );
    const first = patch(one, { pullRequests: [{ url: late }, { url: early }] });
    settledBeforeTeardown(first);
    await untilWaitingOnALock(workspace, {
      waiters: [first],
      blockedBy: gate.pid,
    });
    const second = patch(two, {
      pullRequests: [{ url: early }, { url: late }],
    });
    settledBeforeTeardown(second);
    await untilWaitingOnALock(workspace, {
      waiters: [first, second],
      atLeast: 2,
    });
    const { rows } = await workspace.pool.query<{ waiting: number }>(
      "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
      [gate.pid],
    );
    expect(rows[0]?.waiting).toBe(1);
    await gate.end("ROLLBACK");
    for (const [sent, target] of [
      [await first, one],
      [await second, two],
    ] as const) {
      expect(written(sent).task.pullRequestCount).toBe(2);
      expect((await linksOf(target)).map((link) => link.url)).toEqual([
        early,
        late,
      ]);
    }
  });
});
