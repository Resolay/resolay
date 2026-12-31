import {
  Comment,
  ProjectMember,
  type StatusType,
  type Task,
} from "@resolay/schema";
import fc from "fast-check";
import { expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  createProject,
  joinAsOwner,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  eventsAfter,
  lastSeq,
  link,
  newTask,
  patchTask,
  person,
  readTask,
  statusIdOf,
  unlink,
} from "./task-fixtures.ts";

const targets = ["alice", "bob", "cara", "coder", "reviewer"] as const;
const leavers = ["bob", "cara", "coder", "reviewer"] as const;
const humans = ["bob", "cara"] as const;
type Target = (typeof targets)[number];
type TaskIndex = 0 | 1 | 2 | 3;

type Action =
  | {
      kind: "handoff";
      task: TaskIndex;
      field: "assigneeId" | "delegateId";
      to: Target | null;
      note: boolean;
      byAdmin: boolean;
    }
  | { kind: "status"; task: TaskIndex; type: StatusType }
  | { kind: "leave" | "join"; actor: (typeof leavers)[number] }
  | { kind: "deactivate" | "reactivate"; user: (typeof humans)[number] }
  | { kind: "link" | "unlink"; blocker: TaskIndex; blocked: TaskIndex }
  | { kind: "parent"; task: TaskIndex; parent: TaskIndex | null }
  | {
      kind: "comment";
      task: TaskIndex;
      type: "comment" | "agent_progress" | "handoff";
      reply: boolean;
    }
  | { kind: "edit" | "delete"; task: TaskIndex };

const task = fc.constantFrom<TaskIndex>(0, 1, 2, 3);
const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("handoff" as const),
      task,
      field: fc.constantFrom("assigneeId" as const, "delegateId" as const),
      to: fc.option(fc.constantFrom(...targets), { nil: null }),
      note: fc.boolean(),
      byAdmin: fc.boolean(),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("status" as const),
      task,
      type: fc.constantFrom<StatusType>("started", "completed", "canceled"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constantFrom("leave" as const, "join" as const),
      actor: fc.constantFrom(...leavers),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constantFrom("deactivate" as const, "reactivate" as const),
      user: fc.constantFrom(...humans),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constantFrom(
        "link" as const,
        "link" as const,
        "unlink" as const,
      ),
      blocker: task,
      blocked: task,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("parent" as const),
      task,
      parent: fc.option(task, { nil: null }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("comment" as const),
      task,
      type: fc.constantFrom(
        "comment" as const,
        "comment" as const,
        "agent_progress" as const,
        "handoff" as const,
      ),
      reply: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constantFrom("edit" as const, "delete" as const),
      task,
    }),
  },
);

const seen = { unblocked: 0, comments: 0 };

type Stage = {
  workspace: Workspace;
  alice: Credentials;
  ids: Record<Target, string>;
};

async function stage(): Promise<Stage> {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const cara = await person(workspace, "cara");
  const coder = await addAgent(workspace, "coder");
  const reviewer = await addAgent(workspace, "reviewer");
  return {
    workspace,
    alice: alice.credentials,
    ids: {
      alice: alice.id,
      bob: bob.id,
      cara: cara.id,
      coder: coder.id,
      reviewer: reviewer.id,
    },
  };
}

async function activeMembers(
  workspace: Workspace,
  key: string,
): Promise<Set<string>> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/projects/${key}/members?limit=200`,
    { as: workspace.admin },
  );
  return new Set(
    (sent.body as { data: unknown[] }).data
      .map((row) => ProjectMember.parse(row))
      .filter((member) => member.actor.deactivatedAt === null)
      .map((member) => member.actor.id),
  );
}

async function checkTask(
  { workspace }: Stage,
  members: ReadonlySet<string>,
  id: string,
): Promise<Task> {
  const stored = await readTask(workspace, workspace.admin, id);
  expect(
    stored.delegateId === null || stored.delegateId !== stored.assigneeId,
  ).toBe(true);
  expect(stored.holderId).toBe(stored.delegateId ?? stored.assigneeId);
  if (stored.delegateId !== null) {
    expect(members.has(stored.delegateId)).toBe(true);
  }

  const { rows: history } = await workspace.pool.query<{
    id: string;
    relay: boolean;
    changes: Record<string, { to: string | null }>;
  }>(
    "SELECT id, relay, changes FROM task_change WHERE task_id = $1 ORDER BY id",
    [id],
  );
  expect(history).toHaveLength(stored.version);
  let held = {
    assigneeId: null as string | null,
    delegateId: null as string | null,
  };
  for (const { relay, changes } of history) {
    expect(relay).toBe("assigneeId" in changes || "delegateId" in changes);
    held = {
      assigneeId: changes.assigneeId ? changes.assigneeId.to : held.assigneeId,
      delegateId: changes.delegateId ? changes.delegateId.to : held.delegateId,
    };
  }
  expect(held).toEqual({
    assigneeId: stored.assigneeId,
    delegateId: stored.delegateId,
  });

  const { rows: notes } = await workspace.pool.query<{
    relay: boolean | null;
  }>(
    `SELECT task_change.relay FROM comment
     LEFT JOIN task_change ON task_change.id = comment.change_id AND task_change.task_id = comment.task_id
     WHERE comment.task_id = $1 AND comment.type = 'handoff'`,
    [id],
  );
  expect(notes.every((note) => note.relay === true)).toBe(true);
  return stored;
}

async function commentsOf(
  workspace: Workspace,
  id: string,
): Promise<Comment[]> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${id}/comments?limit=200`,
    { as: workspace.admin },
  );
  expect(sent.status).toBe(200);
  return (sent.body as { data: unknown[] }).data.map((row) =>
    Comment.parse(row),
  );
}

async function cyclesAmong(
  workspace: Workspace,
  ids: readonly string[],
): Promise<{ tree: number; blocks: number }> {
  const { rows } = await workspace.pool.query<{ tree: number; blocks: number }>(
    `WITH RECURSIVE
       up(origin, at) AS (
         SELECT id, parent_id FROM task WHERE id = ANY($1::uuid[]) AND parent_id IS NOT NULL
         UNION
         SELECT up.origin, task.parent_id FROM up JOIN task ON task.id = up.at WHERE task.parent_id IS NOT NULL
       ),
       walk(origin, at) AS (
         SELECT blocker_id, blocked_id FROM dependency WHERE blocker_id = ANY($1::uuid[])
         UNION
         SELECT walk.origin, dependency.blocked_id FROM walk JOIN dependency ON dependency.blocker_id = walk.at
       )
     SELECT (SELECT count(*) FROM up WHERE origin = at)::integer AS tree,
            (SELECT count(*) FROM walk WHERE origin = at)::integer AS blocks`,
    [ids],
  );
  return rows[0] ?? { tree: -1, blocks: -1 };
}

async function act(
  setup: Stage,
  key: string,
  tasks: readonly Task[],
  statusIds: ReadonlyMap<StatusType, string>,
  step: Action,
  before: ReadonlySet<string>,
): Promise<void> {
  const { workspace, alice, ids } = setup;
  const idOf = (index: TaskIndex) => (tasks[index] as Task).id;
  switch (step.kind) {
    case "handoff": {
      const target = tasks[step.task] as Task;
      const to = step.to === null ? null : ids[step.to];
      const prior = await readTask(workspace, workspace.admin, target.id);
      const sent = await patchTask(
        workspace,
        step.byAdmin ? workspace.admin : alice,
        target.id,
        {
          [step.field]: to,
          ...(step.note
            ? { handoffNote: `@${step.to ?? "alice"} take it` }
            : {}),
        },
      );
      expect([200, 422]).toContain(sent.status);
      const problem = (sent.body as { type?: string }).type;
      if (problem === "urn:resolay:problem:actor-not-member") {
        expect(to !== null && !before.has(to)).toBe(true);
      }
      if (sent.status === 200) {
        const after = (sent.body as { task: Task }).task;
        for (const field of ["assigneeId", "delegateId"] as const) {
          const now = after[field];
          if (now !== null && now !== prior[field]) {
            expect(before.has(now)).toBe(true);
          }
        }
      }
      return;
    }
    case "status": {
      const sent = await patchTask(workspace, alice, idOf(step.task), {
        statusId: statusIds.get(step.type),
      });
      expect(sent.status).toBe(200);
      return;
    }
    case "leave": {
      const sent = await send(
        workspace.app,
        "DELETE",
        `/api/v1/projects/${key}/members/${ids[step.actor]}`,
        { as: alice },
      );
      expect([204, 404]).toContain(sent.status);
      return;
    }
    case "join": {
      const sent = await send(
        workspace.app,
        "PUT",
        `/api/v1/projects/${key}/members/${ids[step.actor]}`,
        { as: alice, body: { role: "member" } },
      );
      expect([200, 201, 422]).toContain(sent.status);
      return;
    }
    case "deactivate":
    case "reactivate": {
      const sent = await send(
        workspace.app,
        "PATCH",
        `/api/v1/users/${ids[step.user]}`,
        {
          as: workspace.admin,
          body: { deactivated: step.kind === "deactivate" },
        },
      );
      expect(sent.status).toBe(200);
      return;
    }
    case "link": {
      const sent = await link(
        workspace,
        alice,
        idOf(step.blocked),
        idOf(step.blocker),
      );
      const expected = step.blocker === step.blocked ? [422] : [200, 201, 409];
      expect(expected).toContain(sent.status);
      return;
    }
    case "unlink": {
      const sent = await unlink(
        workspace,
        alice,
        idOf(step.blocked),
        idOf(step.blocker),
      );
      expect(sent.status).toBe(204);
      return;
    }
    case "parent": {
      const sent = await patchTask(workspace, alice, idOf(step.task), {
        parentId: step.parent === null ? null : idOf(step.parent),
      });
      expect([200, 409]).toContain(sent.status);
      return;
    }
    case "comment": {
      const [latest] = (await commentsOf(workspace, idOf(step.task))).slice(-1);
      const sent = await send(
        workspace.app,
        "POST",
        `/api/v1/tasks/${idOf(step.task)}/comments`,
        {
          as: alice,
          body: {
            body: "Progress @bob",
            type: step.type,
            parentId: step.reply && latest ? latest.id : null,
          },
        },
      );
      expect(sent.status).toBe(
        { comment: 201, agent_progress: 403, handoff: 422 }[step.type],
      );
      return;
    }
    case "edit":
    case "delete": {
      const [mine] = (await commentsOf(workspace, idOf(step.task)))
        .filter((comment) => comment.authorId === ids.alice)
        .slice(-1);
      if (!mine) return;
      const sent = await send(
        workspace.app,
        step.kind === "edit" ? "PATCH" : "DELETE",
        `/api/v1/comments/${mine.id}`,
        {
          as: alice,
          ...(step.kind === "edit" ? { body: { body: "Edited @cara" } } : {}),
        },
      );
      expect(sent.status).toBe(
        step.kind === "delete" ? 204 : mine.deletedAt === null ? 200 : 409,
      );
      return;
    }
  }
}

async function play(
  setup: Stage,
  key: string,
  actions: readonly Action[],
): Promise<void> {
  const { workspace, alice, ids } = setup;
  for (const user of humans) {
    await send(workspace.app, "PATCH", `/api/v1/users/${ids[user]}`, {
      as: workspace.admin,
      body: { deactivated: false },
    });
  }
  const project = await createProject(workspace, alice, key);
  await joinAsOwner(workspace, key);
  for (const actor of leavers) await setMember(workspace, key, ids[actor]);
  const tasks: Task[] = [];
  for (const title of ["First", "Second", "Third", "Fourth"]) {
    tasks.push(
      await newTask(workspace, alice, {
        projectId: project.id,
        title,
        assigneeId: ids.alice,
      }),
    );
  }
  const statusIds = new Map<StatusType, string>();
  for (const type of ["started", "completed", "canceled"] as const) {
    statusIds.set(type, await statusIdOf(workspace, key, type));
  }
  const taskIds = tasks.map((row) => row.id);
  const owed = new Map(taskIds.map((id) => [id, false]));
  const commentShapes = new Map<string, string>();

  for (const step of actions) {
    const before = await activeMembers(workspace, key);
    const from = await lastSeq(workspace);
    await act(setup, key, tasks, statusIds, step, before);
    const members = await activeMembers(workspace, key);
    const unblocked = new Set(
      (await eventsAfter(workspace, from, "task.unblocked")).map(
        (event) => event.taskId,
      ),
    );
    seen.unblocked += unblocked.size;
    for (const id of taskIds) {
      const stored = await checkTask(setup, members, id);
      const resolved =
        stored.completedAt !== null || stored.canceledAt !== null;
      if (unblocked.has(id)) {
        expect(
          owed.get(id) && !stored.isBlocked,
          "task.unblocked goes only to a task that was blocked and no longer is",
        ).toBe(true);
      }
      owed.set(
        id,
        unblocked.has(id)
          ? false
          : stored.isBlocked || (!resolved && owed.get(id) === true),
      );
      expect(
        !owed.get(id) || stored.isBlocked,
        "a task that stops being blocked gets task.unblocked",
      ).toBe(true);
    }
    const { rows: shapes } = await workspace.pool.query<{
      id: string;
      shape: string;
    }>(
      "SELECT id, type || ':' || coalesce(change_id::text, '') AS shape FROM comment WHERE task_id = ANY($1::uuid[])",
      [taskIds],
    );
    for (const { id, shape } of shapes) {
      expect(
        commentShapes.get(id) ?? shape,
        "a comment's type and change never change",
      ).toBe(shape);
      if (!commentShapes.has(id)) seen.comments += 1;
      commentShapes.set(id, shape);
    }
    expect(
      await cyclesAmong(workspace, taskIds),
      "parent links and blocks edges form no cycle",
    ).toEqual({
      tree: 0,
      blocks: 0,
    });
    const { rows } = await workspace.pool.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM comment JOIN actor ON actor.id = comment.author_id
       WHERE comment.type = 'agent_progress' AND actor.kind <> 'agent'`,
    );
    expect(rows[0]?.count, "only agents author agent_progress comments").toBe(
      0,
    );
  }
}

test("random hand-offs, status and parent changes, edges, comments, leaves, joins, and deactivations keep the hand-off, change, comment, and graph rules, and send no missed or false task.unblocked", {
  timeout: 300_000,
}, async () => {
  const setup = await stage();
  const completingABlockerThenCommenting: Action[] = [
    { kind: "link", blocker: 0, blocked: 1 },
    { kind: "status", task: 0, type: "completed" },
    ...Array.from(
      { length: 16 },
      (): Action => ({
        kind: "comment",
        task: 2,
        type: "comment",
        reply: false,
      }),
    ),
  ];
  const scriptedCases: [Action[]][] = [[completingABlockerThenCommenting]];
  const randomRuns = 25;
  let run = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(action, { minLength: 8, maxLength: 20 }),
      async (actions) => {
        run += 1;
        await play(setup, `M${run.toString().padStart(3, "0")}`, actions);
      },
    ),
    { numRuns: scriptedCases.length + randomRuns, examples: scriptedCases },
  );
  expect(seen.unblocked).toBeGreaterThan(0);
  expect(seen.comments).toBeGreaterThan(15);
});
