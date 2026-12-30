import { EventsPage, TaskDetail, TimelineItem } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import { createProject, setMember, setUpWorkspace } from "./fixtures.ts";
import {
  eventsOfType,
  lastSeq,
  link,
  newTask,
  patchTask,
  person,
  refused,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

async function crossProject() {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  const sec = await createProject(workspace, bob.credentials, "SEC");
  await setMember(workspace, "ENG", bob.id, "member", alice.credentials);
  const engTask = (title: string, body: Record<string, unknown> = {}) =>
    newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title,
      ...body,
    });
  const secret = (title: string, body: Record<string, unknown> = {}) =>
    newTask(workspace, bob.credentials, {
      projectId: sec.id,
      title,
      ...body,
    });
  const pull = async (as: Credentials, after: number) => {
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/events?after=${after}&limit=500`,
      { as },
    );
    expect(sent.status).toBe(200);
    return EventsPage.parse(sent.body).data;
  };
  return { workspace, alice, bob, engTask, secret, pull };
}

describe("tasks the reader cannot read", () => {
  test("the dependency-cycle path names a task the caller cannot read only as a hidden placeholder", async () => {
    const { workspace, alice, bob, engTask, secret } = await crossProject();
    const first = await engTask("First");
    const second = await engTask("Second");
    const middle = await secret("Middle");
    expect(
      (await link(workspace, bob.credentials, middle.id, first.id)).status,
    ).toBe(201);
    expect(
      (await link(workspace, bob.credentials, second.id, middle.id)).status,
    ).toBe(201);
    const problem = refused(
      await link(workspace, alice.credentials, first.id, second.id),
      "dependency-cycle",
    );
    expect(problem.cycle).toEqual([
      "ENG-2",
      "ENG-1",
      { id: middle.id, hidden: true },
      "ENG-2",
    ]);
    expect(JSON.stringify(problem)).not.toMatch(/Middle|SEC-/);
    const seenByBob = refused(
      await link(workspace, bob.credentials, first.id, second.id),
      "dependency-cycle",
    );
    expect(seenByBob.cycle).toEqual(["ENG-2", "ENG-1", "SEC-1", "ENG-2"]);
  });

  test("task.unblocked lists a blocker the reader cannot read as a hidden placeholder, in GET /events", async () => {
    const { workspace, alice, bob, engTask, secret, pull } =
      await crossProject();
    const waiting = await engTask("Waiting");
    const blocker = await secret("Secret blocker");
    await link(workspace, bob.credentials, waiting.id, blocker.id);
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, bob.credentials, blocker.id, {
        statusId: await statusIdOf(
          workspace,
          "SEC",
          "completed",
          bob.credentials,
        ),
      }),
    );
    const [forAlice] = eventsOfType(
      await pull(alice.credentials, from),
      "task.unblocked",
    );
    expect(forAlice?.data.blockers).toEqual([{ id: blocker.id, hidden: true }]);
    const [forBob] = eventsOfType(
      await pull(bob.credentials, from),
      "task.unblocked",
    );
    expect(forBob?.data.blockers).toEqual([
      {
        id: blocker.id,
        identifier: "SEC-1",
        projectId: blocker.projectId,
        outcomeId: null,
        statusType: "completed",
      },
    ]);
  });

  test("task.children_resolved lists a child the reader cannot read as a hidden placeholder", async () => {
    const { workspace, alice, bob, engTask, secret, pull } =
      await crossProject();
    const parent = await engTask("Parent");
    const child = await secret("Secret child", { parentId: parent.id });
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, bob.credentials, child.id, {
        statusId: await statusIdOf(
          workspace,
          "SEC",
          "canceled",
          bob.credentials,
        ),
      }),
    );
    const [resolved] = eventsOfType(
      await pull(alice.credentials, from),
      "task.children_resolved",
    );
    expect(resolved?.taskId).toBe(parent.id);
    expect(resolved?.data.children).toEqual([{ id: child.id, hidden: true }]);
  });

  test("a task read with include=graph shows a parent, child, blocker, or blocked task the caller cannot read as a hidden placeholder", async () => {
    const { workspace, alice, bob, engTask, secret } = await crossProject();
    const parent = await secret("Secret parent");
    const center = await engTask("Center");
    written(
      await patchTask(workspace, bob.credentials, center.id, {
        parentId: parent.id,
      }),
    );
    const child = await secret("Secret child", { parentId: center.id });
    const blocker = await secret("Secret blocker");
    const blocked = await secret("Secret blocked");
    await link(workspace, bob.credentials, center.id, blocker.id);
    await link(workspace, bob.credentials, blocked.id, center.id);
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${center.id}?include=graph`,
      { as: alice.credentials },
    );
    expect(sent.status).toBe(200);
    const detail = TaskDetail.parse(sent.body);
    expect(detail.graph?.nodes.filter((node) => "hidden" in node)).toEqual(
      expect.arrayContaining(
        [parent, child, blocker, blocked].map((task) => ({
          id: task.id,
          hidden: true,
        })),
      ),
    );
    expect(detail.graph?.edges).toHaveLength(4);
    expect(JSON.stringify(detail)).not.toMatch(/Secret|SEC-/);
  });

  test("a timeline names a dependency on a task the reader cannot read by its ID only", async () => {
    const { workspace, alice, bob, engTask, secret } = await crossProject();
    const waiting = await engTask("Waiting");
    const blocker = await secret("Secret blocker");
    await link(workspace, bob.credentials, waiting.id, blocker.id);
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${waiting.id}/timeline`,
      { as: alice.credentials },
    );
    const items = (sent.body as { data: unknown[] }).data.map((item) =>
      TimelineItem.parse(item),
    );
    expect(
      items.flatMap((item) =>
        item.kind === "change" && item.change.changes.blockerIds
          ? [item.change.changes.blockerIds]
          : [],
      ),
    ).toEqual([{ from: [], to: [blocker.id] }]);
    expect(JSON.stringify(sent.body)).not.toMatch(/Secret|SEC-/);
    refused(
      await send(workspace.app, "GET", `/api/v1/tasks/${blocker.id}`, {
        as: alice.credentials,
      }),
      "not-found",
    );
  });
});
