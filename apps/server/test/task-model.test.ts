import { ProjectMember, type StatusType, type Task } from "@resolay/schema";
import fc from "fast-check";
import { expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  newTask,
  patchTask,
  person,
  readTask,
  statusIdOf,
} from "./task-fixtures.ts";

const targets = ["alice", "bob", "cara", "coder", "reviewer"] as const;
const leavers = ["bob", "cara", "coder", "reviewer"] as const;
const humans = ["bob", "cara"] as const;
type Target = (typeof targets)[number];

type Action =
  | {
      kind: "handoff";
      task: 0 | 1;
      field: "assigneeId" | "delegateId";
      to: Target | null;
      note: boolean;
      byAdmin: boolean;
    }
  | { kind: "status"; task: 0 | 1; type: StatusType }
  | { kind: "leave" | "join"; actor: (typeof leavers)[number] }
  | { kind: "deactivate" | "reactivate"; user: (typeof humans)[number] };

const task = fc.constantFrom<0 | 1>(0, 1);
const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 5,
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
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("status" as const),
      task,
      type: fc.constantFrom<StatusType>("started", "completed", "canceled"),
    }),
  },
  {
    weight: 2,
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
);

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
): Promise<void> {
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
  for (const actor of leavers) await setMember(workspace, key, ids[actor]);
  const tasks: Task[] = [];
  for (const title of ["First", "Second"]) {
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

  for (const step of actions) {
    const before = await activeMembers(workspace, key);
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
        break;
      }
      case "status": {
        const target = tasks[step.task] as Task;
        const sent = await patchTask(workspace, alice, target.id, {
          statusId: statusIds.get(step.type),
        });
        expect(sent.status).toBe(200);
        break;
      }
      case "leave": {
        const sent = await send(
          workspace.app,
          "DELETE",
          `/api/v1/projects/${key}/members/${ids[step.actor]}`,
          { as: alice },
        );
        expect([204, 404]).toContain(sent.status);
        break;
      }
      case "join": {
        const sent = await send(
          workspace.app,
          "PUT",
          `/api/v1/projects/${key}/members/${ids[step.actor]}`,
          { as: alice, body: { role: "member" } },
        );
        expect([200, 201, 422]).toContain(sent.status);
        break;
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
        break;
      }
    }
    const members = await activeMembers(workspace, key);
    for (const { id } of tasks) await checkTask(setup, members, id);
  }
}

test("random hand-offs, status changes, leaves, joins, and deactivations keep A1 to A4, H1, and C1, and the relay trail replays to the stored fields", {
  timeout: 300_000,
}, async () => {
  const setup = await stage();
  let run = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(action, { minLength: 4, maxLength: 14 }),
      async (actions) => {
        run += 1;
        await play(setup, `M${run.toString().padStart(3, "0")}`, actions);
      },
    ),
    { numRuns: 25 },
  );
});
