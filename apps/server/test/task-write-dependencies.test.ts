import { Label, type Task, type TaskChanges, Timeline } from "@resolay/schema";
import { beforeAll, describe, expect, test } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  eventsAfter,
  eventsOfType,
  lastSeq,
  link,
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
let alice: Credentials;
let bob: { credentials: Credentials; id: string };
let projects = 0;

beforeAll(async () => {
  workspace = await setUpWorkspace();
  alice = (await person(workspace, "alice")).credentials;
  bob = await person(workspace, "bob");
});

async function project(): Promise<{ id: string; key: string }> {
  projects += 1;
  const key = `W${projects}`;
  return { id: (await createProject(workspace, alice, key)).id, key };
}

function task(
  projectId: string,
  title: string,
  fields: Record<string, unknown> = {},
): Promise<Task> {
  return newTask(workspace, alice, { projectId, title, ...fields });
}

async function secretTask(title: string): Promise<Task> {
  projects += 1;
  const { id } = await createProject(
    workspace,
    bob.credentials,
    `WS${projects}`,
  );
  return newTask(workspace, bob.credentials, { projectId: id, title });
}

async function linked(blocked: Task, blocker: Task): Promise<void> {
  const sent = await link(workspace, alice, blocked.id, blocker.id);
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
}

function since(from: number) {
  return eventsAfter(workspace, from, "task.*,dependency.*");
}

async function neighbors(target: Task) {
  const identifiers = async (query: string) =>
    (await listTasks(workspace, alice, query)).data
      .map((row) => row.identifier)
      .sort();
  return {
    blockers: await identifiers(`blocks=${target.id}`),
    blocking: await identifiers(`blockedBy=${target.id}`),
  };
}

async function dependencyHistory(target: Task): Promise<TaskChanges[]> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${target.id}/timeline`,
    { as: alice },
  );
  expect(sent.status).toBe(200);
  return Timeline.parse(sent.body).data.flatMap((item) =>
    item.kind === "change" &&
    (item.change.changes.blockerIds || item.change.changes.blockingIds)
      ? [item.change.changes]
      : [],
  );
}

function snapshot(targets: readonly Task[]) {
  return Promise.all(
    targets.map(async (target) => ({
      task: await readTask(workspace, alice, target.id),
      neighbors: await neighbors(target),
    })),
  );
}

async function writesNothing(
  targets: readonly Task[],
  write: () => Promise<Sent>,
): Promise<Sent> {
  const before = await snapshot(targets);
  const from = await lastSeq(workspace);
  const sent = await write();
  expect(await snapshot(targets)).toEqual(before);
  expect(await since(from)).toEqual([]);
  return sent;
}

describe("dependencies in PATCH /tasks/{ref}", () => {
  test("blockedBy adds blockers and blocks adds dependents, by UUID or identifier, with dependency.created, history on both tasks, and a version and ETag that count the entries", async () => {
    const { id } = await project();
    const api = await task(id, "Export API");
    const button = await task(id, "Export button");
    const release = await task(id, "Release");
    const integration = await task(id, "Integration test");
    const from = await lastSeq(workspace);
    const sent = await patchTask(workspace, alice, integration.identifier, {
      blockedBy: [api.id, button.identifier],
      blocks: [release.identifier],
    });
    const result = written(sent);
    expect(result.change).toBeNull();
    expect(result.task.isBlocked).toBe(true);
    expect(result.task.version).toBe(integration.version + 3);
    expect(sent.headers.get("etag")).toBe(`"${integration.version + 3}"`);
    expect(await readTask(workspace, alice, integration.id)).toEqual(
      result.task,
    );
    expect(await neighbors(integration)).toEqual({
      blockers: [api.identifier, button.identifier].sort(),
      blocking: [release.identifier],
    });

    const events = await since(from);
    expect(events.map((event) => event.type)).toEqual([
      "dependency.created",
      "dependency.created",
      "dependency.created",
    ]);
    expect(
      eventsOfType(events, "dependency.created").map(({ data }) => [
        data.object.blockerId,
        data.object.blockedId,
      ]),
    ).toEqual([
      [integration.id, release.id],
      [api.id, integration.id],
      [button.id, integration.id],
    ]);
    expect(await dependencyHistory(integration)).toEqual([
      { blockingIds: { from: [], to: [release.id] } },
      { blockerIds: { from: [], to: [api.id] } },
      { blockerIds: { from: [api.id], to: [api.id, button.id].sort() } },
    ]);
    for (const blocker of [api, button]) {
      expect(await dependencyHistory(blocker)).toEqual([
        { blockingIds: { from: [], to: [integration.id] } },
      ]);
    }
    expect(await dependencyHistory(release)).toEqual([
      { blockerIds: { from: [], to: [integration.id] } },
    ]);
  });

  test("removeBlockedBy removes blockers and removeBlocks removes dependents, with dependency.deleted, and task.unblocked once the last unresolved blocker goes", async () => {
    const { id } = await project();
    const api = await task(id, "Export API");
    const button = await task(id, "Export button");
    const release = await task(id, "Release");
    const integration = await task(id, "Integration test");
    await linked(integration, api);
    await linked(integration, button);
    await linked(release, integration);
    const before = await readTask(workspace, alice, integration.id);
    expect(before.isBlocked).toBe(true);

    const from = await lastSeq(workspace);
    const result = written(
      await patchTask(workspace, alice, integration.id, {
        removeBlockedBy: [api.identifier, button.id],
        removeBlocks: [release.id],
      }),
    );
    expect(result.change).toBeNull();
    expect(result.task.isBlocked).toBe(false);
    expect(result.task.version).toBe(before.version + 3);
    expect(await neighbors(integration)).toEqual({
      blockers: [],
      blocking: [],
    });
    const events = await since(from);
    expect(events.map((event) => [event.type, event.taskId])).toEqual([
      ["dependency.deleted", release.id],
      ["task.unblocked", release.id],
      ["dependency.deleted", integration.id],
      ["dependency.deleted", integration.id],
      ["task.unblocked", integration.id],
    ]);
    expect(
      eventsOfType(events, "dependency.deleted").map(({ data }) => [
        data.object.blockerId,
        data.object.blockedId,
      ]),
    ).toEqual([
      [integration.id, release.id],
      [api.id, integration.id],
      [button.id, integration.id],
    ]);
    expect((await dependencyHistory(integration)).slice(-3)).toEqual([
      { blockingIds: { from: [release.id], to: [] } },
      { blockerIds: { from: [api.id, button.id].sort(), to: [button.id] } },
      { blockerIds: { from: [button.id], to: [] } },
    ]);
  });

  test("repeating an added dependency or removing a missing one writes nothing and answers the same version with change null", async () => {
    const { id } = await project();
    const api = await task(id, "Export API");
    const button = await task(id, "Export button");
    const integration = await task(id, "Integration test");
    await linked(integration, api);
    const sent = await writesNothing([api, button, integration], () =>
      patchTask(workspace, alice, integration.id, {
        removeBlocks: [api.identifier],
        removeBlockedBy: [button.id],
        blocks: [],
        blockedBy: [api.id],
      }),
    );
    const current = await readTask(workspace, alice, integration.id);
    expect(written(sent)).toEqual({ task: current, change: null });
    expect(sent.headers.get("etag")).toBe(`"${current.version}"`);
  });

  test("change holds the field changes only: null for a PATCH that edits only dependencies, and the field entry alone when both change, with the field write's events and history first", async () => {
    const { id } = await project();
    const api = await task(id, "Export API");
    const button = await task(id, "Export button");
    const integration = await task(id, "Integration test");

    const dependencyOnly = written(
      await patchTask(workspace, alice, integration.id, {
        blockedBy: [api.id],
      }),
    );
    expect(dependencyOnly.change).toBeNull();
    expect(await dependencyHistory(integration)).toEqual([
      { blockerIds: { from: [], to: [api.id] } },
    ]);

    const from = await lastSeq(workspace);
    const both = written(
      await patchTask(workspace, alice, integration.id, {
        title: "Integration suite",
        blockedBy: [button.id],
      }),
    );
    expect(both.change?.change.changes).toEqual({
      title: { from: "Integration test", to: "Integration suite" },
    });
    expect(both.task).toMatchObject({
      title: "Integration suite",
      version: dependencyOnly.task.version + 2,
    });
    expect((await since(from)).map((event) => event.type)).toEqual([
      "task.updated",
      "dependency.created",
    ]);
    const timeline = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${integration.id}/timeline`,
      { as: alice },
    );
    const changes = Timeline.parse(timeline.body).data.flatMap((item) =>
      item.kind === "change" ? [item.change] : [],
    );
    expect(changes.slice(-2).map((change) => change.changes)).toEqual([
      { title: { from: "Integration test", to: "Integration suite" } },
      {
        blockerIds: { from: [api.id], to: [api.id, button.id].sort() },
      },
    ]);
    expect(changes.at(-2)?.id).toBe(both.change?.change.id);
  });

  test("removals apply before additions, so one PATCH reverses an edge that blockedBy alone would refuse as a cycle", async () => {
    const { id } = await project();
    const a = await task(id, "A");
    const b = await task(id, "B");
    await linked(b, a);
    const problem = refused(
      await patchTask(workspace, alice, a.id, { blockedBy: [b.id] }),
      "dependency-cycle",
    );
    expect(problem.cycle).toEqual([b.identifier, a.identifier, b.identifier]);

    written(
      await patchTask(workspace, alice, a.id, {
        removeBlocks: [b.id],
        blockedBy: [b.identifier],
      }),
    );
    expect(await neighbors(a)).toEqual({
      blockers: [b.identifier],
      blocking: [],
    });
  });

  test("a dependency that would close a cycle answers 409 dependency-cycle with the cycle, and nothing of the write lands: fields, other edges, events, versions", async () => {
    const { id } = await project();
    const a = await task(id, "A");
    const b = await task(id, "B");
    const c = await task(id, "C");
    const x = await task(id, "X");
    const y = await task(id, "Y");
    await linked(b, a);
    await linked(c, b);
    await linked(a, y);
    const problem = refused(
      await writesNothing([a, b, c, x, y], () =>
        patchTask(workspace, alice, a.id, {
          title: "Renamed",
          removeBlockedBy: [y.id],
          blocks: [x.id],
          blockedBy: [c.identifier],
        }),
      ),
      "dependency-cycle",
    );
    expect(problem.cycle).toEqual([
      c.identifier,
      a.identifier,
      b.identifier,
      c.identifier,
    ]);
  });

  test("blocks or blockedBy naming the task itself answers 422 dependency-on-itself and writes nothing", async () => {
    const { id } = await project();
    const lonely = await task(id, "Lonely");
    const other = await task(id, "Other");
    for (const field of ["blocks", "blockedBy"]) {
      refused(
        await writesNothing([lonely, other], () =>
          patchTask(workspace, alice, lonely.id, {
            title: "Renamed",
            [field]: [other.id, lonely.identifier],
          }),
        ),
        "dependency-on-itself",
      );
    }
  });

  test("a task the caller cannot read answers 404 and writes nothing, and a cycle through one shows it as a hidden placeholder", async () => {
    const { id, key } = await project();
    await setMember(workspace, key, bob.id);
    const first = await task(id, "First");
    const second = await task(id, "Second");
    const middle = await secretTask("Middle");
    for (const dependencies of [
      { blockedBy: [middle.id] },
      { blocks: [middle.identifier] },
      { removeBlockedBy: [middle.id] },
      { removeBlocks: [middle.identifier] },
    ]) {
      refused(
        await writesNothing([first], () =>
          patchTask(workspace, alice, first.id, {
            title: "Renamed",
            ...dependencies,
          }),
        ),
        "not-found",
      );
    }

    for (const [blocked, blocker] of [
      [middle, first],
      [second, middle],
    ] as const) {
      expect(
        (await link(workspace, bob.credentials, blocked.id, blocker.id)).status,
      ).toBe(201);
    }
    const problem = refused(
      await writesNothing([first, second], () =>
        patchTask(workspace, alice, first.id, { blockedBy: [second.id] }),
      ),
      "dependency-cycle",
    );
    expect(problem.cycle).toEqual([
      second.identifier,
      first.identifier,
      { id: middle.id, hidden: true },
      second.identifier,
    ]);
    expect(JSON.stringify(problem)).not.toMatch(/Middle|WS\d+-/);
  });

  test("If-Match at an old version answers 412 to a dependency PATCH and writes nothing, and the current version passes with an ETag that counts the entries", async () => {
    const { id } = await project();
    const a = await task(id, "A");
    const b = await task(id, "B");
    written(await patchTask(workspace, alice, a.id, { title: "A again" }));
    const stale = refused(
      await writesNothing([a, b], () =>
        patchTask(
          workspace,
          alice,
          a.id,
          { blockedBy: [b.id] },
          { "If-Match": `"${a.version}"` },
        ),
      ),
      "precondition-failed",
    );
    expect(stale.version).toBe(a.version + 1);

    const sent = await patchTask(
      workspace,
      alice,
      a.id,
      { blockedBy: [b.id] },
      { "If-Match": `"${a.version + 1}"` },
    );
    expect(written(sent).task.version).toBe(a.version + 2);
    expect(sent.headers.get("etag")).toBe(`"${a.version + 2}"`);
  });

  test("a dependency PATCH with an Idempotency-Key replays its first answer on a repeat and writes nothing again", async () => {
    const { id } = await project();
    const a = await task(id, "A");
    const b = await task(id, "B");
    const c = await task(id, "C");
    const headers = { "idempotency-key": "edit-dependencies-once" };
    const body = { title: "A again", blockedBy: [b.id], blocks: [c.id] };
    const first = await patchTask(workspace, alice, a.id, body, headers);
    written(first);
    const again = await writesNothing([a, b, c], () =>
      patchTask(workspace, alice, a.id, body, headers),
    );
    expect(written(again)).toEqual(written(first));
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(again.headers.get("etag")).toBe(first.headers.get("etag"));
  });

  test("dependency PATCHes racing a label deletion that relabels the same tasks all land, and nothing deadlocks", {
    timeout: 60_000,
  }, async () => {
    for (let round = 0; round < 5; round += 1) {
      const { id } = await project();
      const created = await send(workspace.app, "POST", "/api/v1/labels", {
        as: alice,
        body: { name: `race-${round}`, color: "#00aa55", projectId: id },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const label = Label.parse(created.body);
      const chain: Task[] = [];
      for (let i = 0; i < 8; i += 1) {
        chain.push(await task(id, `Step ${i}`, { labelIds: [label.id] }));
      }
      const answers = await Promise.all([
        ...chain.map((target, i) =>
          patchTask(workspace, alice, target.id, {
            blockedBy: chain
              .slice(Math.max(0, i - 2), i)
              .map((step) => step.id),
          }),
        ),
        send(workspace.app, "DELETE", `/api/v1/labels/${label.id}`, {
          as: alice,
        }),
      ]);
      expect(answers.map((sent) => sent.status)).toEqual([
        ...chain.map(() => 200),
        204,
      ]);
      for (const [i, target] of chain.entries()) {
        expect((await readTask(workspace, alice, target.id)).labelIds).toEqual(
          [],
        );
        expect((await neighbors(target)).blockers).toEqual(
          chain
            .slice(Math.max(0, i - 2), i)
            .map((step) => step.identifier)
            .sort(),
        );
      }
    }
  });
});

describe("dependencies in POST /tasks", () => {
  test("blocks and blockedBy create the task with its dependencies, their events after task.created, history on both tasks, and a version and ETag that count the entries", async () => {
    const { id } = await project();
    const api = await task(id, "Export API");
    const release = await task(id, "Release");
    const from = await lastSeq(workspace);
    const sent = await postTask(workspace, alice, {
      projectId: id,
      title: "Integration test",
      blockedBy: [api.identifier],
      blocks: [release.id],
    });
    const created = written(sent, 201);
    expect(created.change?.change.changes.title).toEqual({
      from: null,
      to: "Integration test",
    });
    expect(created.task.isBlocked).toBe(true);
    expect(created.task.version).toBe(3);
    expect(sent.headers.get("etag")).toBe('"3"');
    expect(await readTask(workspace, alice, created.task.id)).toEqual(
      created.task,
    );
    expect(await neighbors(created.task)).toEqual({
      blockers: [api.identifier],
      blocking: [release.identifier],
    });

    const events = await since(from);
    expect(events.map((event) => event.type)).toEqual([
      "task.created",
      "dependency.created",
      "dependency.created",
    ]);
    expect(
      eventsOfType(events, "dependency.created").map(({ data }) => [
        data.object.blockerId,
        data.object.blockedId,
      ]),
    ).toEqual([
      [created.task.id, release.id],
      [api.id, created.task.id],
    ]);
    expect(await dependencyHistory(created.task)).toEqual([
      { blockingIds: { from: [], to: [release.id] } },
      { blockerIds: { from: [], to: [api.id] } },
    ]);
    expect(await dependencyHistory(api)).toEqual([
      { blockingIds: { from: [], to: [created.task.id] } },
    ]);
    expect(await dependencyHistory(release)).toEqual([
      { blockerIds: { from: [], to: [created.task.id] } },
    ]);
  });

  test("removeBlocks or removeBlockedBy on POST /tasks is a 400 and creates nothing", async () => {
    const { id, key } = await project();
    const other = await task(id, "Other");
    for (const field of ["removeBlocks", "removeBlockedBy"]) {
      refused(
        await writesNothing([other], () =>
          postTask(workspace, alice, {
            projectId: id,
            title: "New",
            [field]: [other.id],
          }),
        ),
        "validation",
      );
    }
    expect(
      (await listTasks(workspace, alice, `project=${key}`)).data.map(
        (row) => row.id,
      ),
    ).toEqual([other.id]);
  });

  test("a refused POST creates nothing: a cycle between blocks and blockedBy answers 409 dependency-cycle, and a task the caller cannot read 404", async () => {
    const { id, key } = await project();
    const a = await task(id, "A");
    const b = await task(id, "B");
    await linked(b, a);
    const hidden = await secretTask("Hidden");
    const problem = refused(
      await writesNothing([a, b], () =>
        postTask(workspace, alice, {
          projectId: id,
          title: "New",
          blocks: [a.id],
          blockedBy: [b.identifier],
        }),
      ),
      "dependency-cycle",
    );
    expect(problem.cycle).toEqual([
      b.identifier,
      `${key}-3`,
      a.identifier,
      b.identifier,
    ]);
    for (const dependencies of [
      { blocks: [hidden.id] },
      { blockedBy: [hidden.identifier] },
    ]) {
      refused(
        await writesNothing([a, b], () =>
          postTask(workspace, alice, {
            projectId: id,
            title: "New",
            ...dependencies,
          }),
        ),
        "not-found",
      );
    }
    expect(
      (await listTasks(workspace, alice, `project=${key}`)).data
        .map((row) => row.identifier)
        .sort(),
    ).toEqual([a.identifier, b.identifier].sort());
    expect((await task(id, "Next")).identifier).toBe(`${key}-3`);
  });
});
