import { type Task, TaskDetail, Timeline } from "@resolay/schema";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  link,
  newTask,
  patchTask,
  person,
  projectWithStatuses,
  refused,
  type TestProject,
  written,
} from "./task-fixtures.ts";

let workspace: Workspace;
let alice: { credentials: Credentials; id: string };
let bob: { credentials: Credentials; id: string };
let coder: { id: string };
let reviewer: { id: string };
let projects = 0;

beforeAll(async () => {
  workspace = await setUpWorkspace();
  alice = await person(workspace, "alice");
  bob = await person(workspace, "bob");
  coder = await addAgent(workspace, "coder");
  reviewer = await addAgent(workspace, "reviewer");
});

async function team(): Promise<TestProject> {
  projects += 1;
  const project = await projectWithStatuses(
    workspace,
    alice.credentials,
    `L${projects}`,
  );
  for (const member of [bob.id, coder.id, reviewer.id]) {
    await setMember(
      workspace,
      project.key,
      member,
      "member",
      alice.credentials,
    );
  }
  return project;
}

async function timelineOf(ref: string, query = ""): Promise<Timeline> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${ref}/timeline?${query}`,
    { as: alice.credentials },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return Timeline.parse(sent.body);
}

async function comment(ref: string, body: string, as = alice.credentials) {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/tasks/${ref}/comments`,
    { as, body: { body } },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return sent.body as { id: string };
}

async function handOff(
  as: Credentials,
  target: Task,
  fields: Record<string, unknown>,
  note: string,
) {
  return written(
    await patchTask(workspace, as, target.id, { ...fields, handoffNote: note }),
  );
}

describe("the timeline", () => {
  test("relay=true returns the relay trail of a human, an agent, a reviewer agent, and the human again, each step with its note", async () => {
    const { id, statuses } = await team();
    const task = await newTask(workspace, alice.credentials, {
      projectId: id,
      title: "CSV export",
      assigneeId: alice.id,
    });
    await handOff(
      alice.credentials,
      task,
      { delegateId: coder.id },
      "Add CSV export, see the spec in the description.",
    );
    written(
      await patchTask(workspace, bob.credentials, task.id, {
        statusId: statuses.started,
      }),
    );
    await comment(task.id, "Reading the spec.", bob.credentials);
    await handOff(
      bob.credentials,
      task,
      { delegateId: null },
      "Postgres or SQLite for tests?",
    );
    await handOff(
      alice.credentials,
      task,
      { delegateId: coder.id },
      "Postgres.",
    );
    await handOff(
      bob.credentials,
      task,
      { delegateId: reviewer.id },
      "Review PR #7 against the acceptance criteria.",
    );
    await handOff(
      bob.credentials,
      task,
      { delegateId: null },
      "Approved. One follow-up filed.",
    );
    written(
      await patchTask(workspace, alice.credentials, task.id, {
        statusId: statuses.done,
      }),
    );

    const trail = (await timelineOf(task.identifier, "relay=true")).data;
    expect(trail.every((item) => item.kind === "change")).toBe(true);
    const steps = trail.flatMap((item) =>
      item.kind === "change"
        ? [
            [
              item.change.changes.assigneeId?.to,
              item.change.changes.delegateId?.from,
              item.change.changes.delegateId?.to,
              item.handoff?.body ?? null,
            ],
          ]
        : [],
    );
    expect(steps).toEqual([
      [alice.id, undefined, undefined, null],
      [
        undefined,
        null,
        coder.id,
        "Add CSV export, see the spec in the description.",
      ],
      [undefined, coder.id, null, "Postgres or SQLite for tests?"],
      [undefined, null, coder.id, "Postgres."],
      [
        undefined,
        coder.id,
        reviewer.id,
        "Review PR #7 against the acceptance criteria.",
      ],
      [undefined, reviewer.id, null, "Approved. One follow-up filed."],
    ]);
  });

  test("the full timeline merges changes and comments in time order, and a hand-off note rides on its change and never appears as a comment", async () => {
    const { id } = await team();
    const task = await newTask(workspace, alice.credentials, {
      projectId: id,
      title: "Merge order",
    });
    const first = await comment(task.id, "Before the hand-off.");
    const handoff = await handOff(
      alice.credentials,
      task,
      { delegateId: bob.id },
      "Over to you.",
    );
    const second = await comment(
      task.id,
      "After the hand-off.",
      bob.credentials,
    );
    written(
      await patchTask(workspace, bob.credentials, task.id, { title: "Merged" }),
    );

    const items = (await timelineOf(task.id)).data;
    expect(
      items.map((item) =>
        item.kind === "change"
          ? `change:${Object.keys(item.change.changes).sort().join(",")}`
          : `comment:${item.comment.id}`,
      ),
    ).toEqual([
      "change:statusId,title",
      `comment:${first.id}`,
      "change:delegateId",
      `comment:${second.id}`,
      "change:title",
    ]);
    const withNote = items[2];
    expect(withNote?.kind === "change" && withNote.handoff).toEqual(
      handoff.change?.handoff,
    );
    expect(
      items.filter(
        (item) =>
          item.kind === "comment" &&
          item.comment.id === handoff.change?.handoff?.id,
      ),
    ).toEqual([]);
  });

  test("a deleted hand-off note shows as deleted on its change, and a deleted comment keeps its place with an empty body", async () => {
    const { id } = await team();
    const task = await newTask(workspace, alice.credentials, {
      projectId: id,
      title: "Deletions",
    });
    const note = (
      await handOff(alice.credentials, task, { delegateId: bob.id }, "Secret.")
    ).change?.handoff;
    const remark = await comment(task.id, "Never mind.");
    for (const commentId of [note?.id, remark.id]) {
      const sent = await send(
        workspace.app,
        "DELETE",
        `/api/v1/comments/${commentId}`,
        { as: alice.credentials },
      );
      expect(sent.status).toBe(204);
    }
    const [, change, shown] = (await timelineOf(task.id)).data;
    expect(change?.kind === "change" && change.handoff).toMatchObject({
      id: note?.id,
      body: "",
      deletedAt: expect.any(String),
    });
    expect(shown?.kind === "comment" && shown.comment).toMatchObject({
      id: remark.id,
      body: "",
      deletedAt: expect.any(String),
    });
  });

  test("the timeline of a task the caller cannot read is a 404", async () => {
    const { id } = await team();
    const task = await newTask(workspace, alice.credentials, {
      projectId: id,
      title: "Private",
    });
    const outsider = (await person(workspace, `stranger${projects}`))
      .credentials;
    refused(
      await send(workspace.app, "GET", `/api/v1/tasks/${task.id}/timeline`, {
        as: outsider,
      }),
      "not-found",
    );
  });
});

describe("reading a task with include", () => {
  async function detail(ref: string, include: string): Promise<TaskDetail> {
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${ref}?include=${include}`,
      { as: alice.credentials },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    return TaskDetail.parse(sent.body);
  }

  test("include=relay,graph,comments embeds the relay trail, the depth-1 graph, and the latest 20 comments that are not hand-off notes, oldest first", async () => {
    const { id } = await team();
    const parent = await newTask(workspace, alice.credentials, {
      projectId: id,
      title: "Parent",
    });
    const task = await newTask(workspace, alice.credentials, {
      projectId: id,
      title: "Center",
      parentId: parent.id,
    });
    const child = await newTask(workspace, alice.credentials, {
      projectId: id,
      title: "Child",
      parentId: task.id,
    });
    const grandchild = await newTask(workspace, alice.credentials, {
      projectId: id,
      title: "Grandchild",
      parentId: child.id,
    });
    const blocker = await newTask(workspace, alice.credentials, {
      projectId: id,
      title: "Blocker",
    });
    expect(
      (await link(workspace, alice.credentials, task.id, blocker.id)).status,
    ).toBe(201);
    const posted: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      posted.push((await comment(task.id, `Comment ${i}`)).id);
    }
    await handOff(alice.credentials, task, { delegateId: bob.id }, "Yours.");

    const full = await detail(task.identifier, "relay,graph,comments");
    expect(full.id).toBe(task.id);
    expect(full.relay?.map((item) => item.handoff?.body ?? null)).toEqual([
      "Yours.",
    ]);
    expect(
      full.graph?.nodes
        .map((node) => ("hidden" in node ? "hidden" : node.title))
        .sort(),
    ).toEqual(["Blocker", "Center", "Child", "Parent"].sort());
    expect(full.graph?.nodes.map((node) => node.id)).not.toContain(
      grandchild.id,
    );
    expect(full.comments?.map((c) => c.id)).toEqual(posted.slice(2));

    const plain = await detail(task.id, "");
    expect(plain.relay).toBeUndefined();
    expect(plain.graph).toBeUndefined();
    expect(plain.comments).toBeUndefined();
    expect((await detail(task.id, "graph")).relay).toBeUndefined();
    refused(
      await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${task.id}?include=everything`,
        {
          as: alice.credentials,
        },
      ),
      "validation",
    );
  });

  test.each([
    [
      "the timeline",
      "task_change",
      (id: string) => `/api/v1/tasks/${id}/timeline`,
    ],
    [
      "the relay timeline",
      "task_change",
      (id: string) => `/api/v1/tasks/${id}/timeline?relay=true`,
    ],
    [
      "include=relay",
      "task_change",
      (id: string) => `/api/v1/tasks/${id}?include=relay`,
    ],
    [
      "include=comments",
      "comment",
      (id: string) => `/api/v1/tasks/${id}?include=comments`,
    ],
    [
      "the list of comments",
      "comment",
      (id: string) => `/api/v1/tasks/${id}/comments`,
    ],
  ])(
    "the query that reads %s checks the reader and answers as not-found when access is gone",
    async (_, table, pathOf) => {
      const { id } = await team();
      const task = await newTask(workspace, alice.credentials, {
        projectId: id,
        title: "Restricted",
      });
      await handOff(alice.credentials, task, { delegateId: bob.id }, "Note.");
      await comment(task.id, "Discussion.");
      const path = pathOf(task.id);
      const response = await requestDuringChange(workspace, {
        lock: (tx) =>
          tx.execute(
            sql`LOCK TABLE ${sql.identifier(table)} IN ACCESS EXCLUSIVE MODE`,
          ),
        request: () =>
          send(workspace.app, "GET", path, { as: bob.credentials }),
        beforeCommit: (tx) =>
          tx.execute(
            sql`DELETE FROM project_member WHERE project_id = ${id} AND actor_id = ${bob.id}`,
          ),
      });
      const denied = await send(workspace.app, "GET", path, {
        as: bob.credentials,
      });
      refused(response, "not-found");
      expect({ status: response.status, body: response.body }).toEqual({
        status: denied.status,
        body: denied.body,
      });
    },
    30000,
  );
});
