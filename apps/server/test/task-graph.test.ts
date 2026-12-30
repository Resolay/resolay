import { type Task, TaskGraph } from "@resolay/schema";
import { beforeAll, describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  createProject,
  joinAsOwner,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { holdTaskSummary, settledBeforeTeardown } from "./held-locks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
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
let alice: Credentials;
let bob: Credentials;
let projects = 0;

beforeAll(async () => {
  workspace = await setUpWorkspace();
  alice = (await person(workspace, "alice")).credentials;
  bob = (await person(workspace, "bob")).credentials;
});

function project(): Promise<TestProject> {
  projects += 1;
  return projectWithStatuses(workspace, alice, `G${projects}`);
}

function task(
  projectId: string,
  title: string,
  fields: Record<string, unknown> = {},
): Promise<Task> {
  return newTask(workspace, alice, { projectId, title, ...fields });
}

async function linked(blocked: Task, blocker: Task): Promise<void> {
  expect((await link(workspace, alice, blocked.id, blocker.id)).status).toBe(
    201,
  );
}

async function graphOf(
  ref: string,
  query = "",
  as: Credentials = alice,
): Promise<TaskGraph> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${ref}/graph?${query}`,
    { as },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return TaskGraph.parse(sent.body);
}

function titles(graph: TaskGraph): string[] {
  return graph.nodes.map((node) => ("hidden" in node ? "hidden" : node.title));
}

async function aroundTask() {
  const { id } = await project();
  const grandparent = await task(id, "Grandparent");
  const parent = await task(id, "Parent", { parentId: grandparent.id });
  const center = await task(id, "Center", { parentId: parent.id });
  const child = await task(id, "Child", { parentId: center.id });
  const grandchild = await task(id, "Grandchild", { parentId: child.id });
  const blocker = await task(id, "Blocker");
  const blocked = await task(id, "Blocked");
  await linked(center, blocker);
  await linked(blocked, center);
  return { grandparent, parent, center, child, grandchild, blocker, blocked };
}

describe("the task graph", () => {
  test("the walk follows parent and blocks edges up, down, or both, to the given depth, with the task first", async () => {
    const around = await aroundTask();
    const { center } = around;

    const up = await graphOf(center.identifier, "direction=up&depth=1");
    expect(titles(up)[0]).toBe("Center");
    expect(titles(up).sort()).toEqual(["Blocker", "Center", "Parent"]);
    expect(
      titles(await graphOf(center.id, "direction=up&depth=2")).sort(),
    ).toEqual(["Blocker", "Center", "Grandparent", "Parent"]);
    expect(
      titles(await graphOf(center.id, "direction=down&depth=1")).sort(),
    ).toEqual(["Blocked", "Center", "Child"]);
    expect(
      titles(await graphOf(center.id, "direction=down&edges=parent")).sort(),
    ).toEqual(["Center", "Child", "Grandchild"]);

    const whole = await graphOf(center.id);
    expect(titles(whole).sort()).toEqual(
      [
        "Blocked",
        "Blocker",
        "Center",
        "Child",
        "Grandchild",
        "Grandparent",
        "Parent",
      ].sort(),
    );
    expect(whole.truncated).toBe(false);
    const edge = (from: Task, to: Task, kind: "parent" | "blocks") => ({
      from: from.id,
      to: to.id,
      kind,
    });
    expect(whole.edges).toHaveLength(6);
    expect(whole.edges).toEqual(
      expect.arrayContaining([
        edge(around.grandparent, around.parent, "parent"),
        edge(around.parent, center, "parent"),
        edge(center, around.child, "parent"),
        edge(around.child, around.grandchild, "parent"),
        edge(around.blocker, center, "blocks"),
        edge(center, around.blocked, "blocks"),
      ]),
    );
    expect(
      (await graphOf(center.id, "edges=blocks")).edges.map((e) => e.kind),
    ).toEqual(["blocks", "blocks"]);
  });

  test("each node is a TaskSummary with its status type, holder, blocked state, and parent", async () => {
    const { center, blocker, parent } = await aroundTask();
    const graph = await graphOf(center.id, "depth=1");
    expect(graph.nodes.find((node) => node.id === center.id)).toEqual({
      id: center.id,
      identifier: center.identifier,
      projectId: center.projectId,
      outcomeId: null,
      title: "Center",
      statusType: "backlog",
      dueOn: null,
      assigneeId: null,
      delegateId: null,
      holderId: null,
      isBlocked: true,
      parentId: parent.id,
    });
    expect(graph.nodes.find((node) => node.id === blocker.id)).toMatchObject({
      isBlocked: false,
    });
  });

  test("order=topological puts every blocker before the tasks it blocks", async () => {
    const { id } = await project();
    const ship = await task(id, "Ship");
    const child = (title: string) => task(id, title, { parentId: ship.id });
    const integration = await child("Integration test");
    const api = await child("Export API");
    const button = await child("Export button");
    const schema = await child("Schema");
    await linked(integration, api);
    await linked(integration, button);
    await linked(api, schema);

    const graph = await graphOf(
      ship.id,
      "direction=down&edges=parent,blocks&order=topological",
    );
    const at = (target: Task) =>
      graph.nodes.findIndex((node) => node.id === target.id);
    expect(graph.nodes).toHaveLength(5);
    expect(at(schema)).toBeLessThan(at(api));
    expect(at(api)).toBeLessThan(at(integration));
    expect(at(button)).toBeLessThan(at(integration));
  });

  test("a neighbor the caller cannot read appears as a hidden placeholder with its edge, and the walk does not pass through it", async () => {
    const { id, key } = await project();
    await joinAsOwner(workspace, key);
    const hiddenProject = await createProject(workspace, bob, "GHID");
    await joinAsOwner(workspace, hiddenProject.key);
    const visible = await task(id, "Visible");
    const hidden = await newTask(workspace, bob, {
      projectId: hiddenProject.id,
      title: "Hidden",
    });
    const beyond = await task(id, "Beyond");
    for (const [blocked, blocker] of [
      [visible, hidden],
      [hidden, beyond],
    ] as const) {
      expect(
        (await link(workspace, workspace.admin, blocked.id, blocker.id)).status,
      ).toBe(201);
    }
    const seenByAlice = await graphOf(visible.id);
    expect(seenByAlice.nodes).toEqual([
      expect.objectContaining({ id: visible.id, title: "Visible" }),
      { id: hidden.id, hidden: true },
    ]);
    expect(seenByAlice.edges).toEqual([
      { from: hidden.id, to: visible.id, kind: "blocks" },
    ]);
    expect(JSON.stringify(seenByAlice)).not.toMatch(/Hidden|Beyond|GHID-/);
    expect(titles(await graphOf(visible.id, "", workspace.admin))).toEqual([
      "Visible",
      "Hidden",
      "Beyond",
    ]);
    refused(
      await send(workspace.app, "GET", `/api/v1/tasks/${hidden.id}/graph`, {
        as: alice,
      }),
      "not-found",
    );
  });

  test("a walk that reaches more than 500 tasks stops at 500 and says it was truncated", async () => {
    const { id, key } = await project();
    const root = await task(id, "Root");
    const { rows } = await workspace.pool.query<{ status_id: string }>(
      "SELECT status_id FROM task WHERE id = $1",
      [root.id],
    );
    await workspace.pool.query(
      `INSERT INTO task_alias (project_id, number, task_id)
       SELECT $1, n, uuidv7() FROM generate_series(100, 600) AS n`,
      [id],
    );
    await workspace.pool.query(
      `INSERT INTO task (id, project_id, number, title, status_id, creator_id, parent_id)
       SELECT task_id, project_id, number, 'Child ' || number, $2, $3, $4 FROM task_alias WHERE project_id = $1 AND number >= 100`,
      [id, rows[0]?.status_id, root.creatorId, root.id],
    );
    const graph = await graphOf(`${key}-1`, "direction=down");
    expect(graph.nodes).toHaveLength(500);
    expect(graph.truncated).toBe(true);
    expect(graph.nodes[0]?.id).toBe(root.id);
    expect((await graphOf(root.id, "direction=up")).truncated).toBe(false);
  });

  test("a malformed direction, depth, or edge kind is a 400", async () => {
    const { id } = await project();
    const lone = await task(id, "Lone");
    for (const query of ["direction=sideways", "depth=0", "edges=friends"]) {
      refused(
        await send(
          workspace.app,
          "GET",
          `/api/v1/tasks/${lone.id}/graph?${query}`,
          { as: alice },
        ),
        "validation",
      );
    }
  });
});

test.each([
  ["Upstream", "MOVEDUP"],
  ["Downstream", "MOVEDDOWN"],
])(
  "a graph hides the %s that moved to a private team after it was found",
  async (moved, key) => {
    const { id, key: source } = await project();
    await joinAsOwner(workspace, source);
    const { admin } = workspace;
    const target = await createProject(workspace, admin, key);
    const outcome = result(
      await outcomes(workspace, admin).create({
        name: "Private delivery",
        leadTeamId: target.id,
      }),
      201,
    );
    const upstream = await task(id, "Upstream");
    const downstream = await task(id, "Downstream");
    await linked(downstream, upstream);
    const [hidden, shown] =
      moved === "Upstream" ? [upstream, downstream] : [downstream, upstream];
    const gate = holdTaskSummary(workspace);
    const read = send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${upstream.id}/graph`,
      {
        as: alice,
      },
    );
    settledBeforeTeardown(read);
    await gate.queried;
    written(
      await patchTask(workspace, admin, hidden.id, {
        projectId: target.id,
        outcomeId: outcome.id,
      }),
    );
    gate.resume();
    const response = await read;
    expect(response.status).toBe(200);
    const answer = JSON.stringify(response.body);
    for (const part of [outcome.id, target.id, key, moved]) {
      expect(answer).not.toContain(part);
    }
    expect(response.body).toMatchObject({
      nodes: [upstream, downstream].map(({ id }) =>
        id === hidden.id ? { id, hidden: true } : { id, title: shown.title },
      ),
      edges: [{ from: upstream.id, to: downstream.id, kind: "blocks" }],
    });
  },
  30000,
);
