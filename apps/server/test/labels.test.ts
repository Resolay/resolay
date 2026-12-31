import { randomUUID } from "node:crypto";
import {
  EventsPage,
  Label,
  LabelGroup,
  page,
  TeamDeletionPreview,
  TimelineItem,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  adminWhoIsNotAnOwner,
  storeAsAdminNotOwner,
} from "./admin-not-owner.ts";
import { type Credentials, send } from "./client.ts";
import {
  addUser,
  createProject,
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
  lastSeq,
  newTask,
  patchTask,
  readTask,
  refused,
  storedRows,
  taskAction,
} from "./task-fixtures.ts";

async function createGroup(
  workspace: Workspace,
  as: Credentials,
  body: { name: string; projectId?: string },
) {
  const sent = await send(workspace.app, "POST", "/api/v1/label-groups", {
    as,
    body,
  });
  expect(sent.status).toBe(201);
  return LabelGroup.parse(sent.body);
}

async function createLabel(
  workspace: Workspace,
  as: Credentials,
  body: { name: string; projectId?: string; groupId?: string },
) {
  const sent = await send(workspace.app, "POST", "/api/v1/labels", {
    as,
    body: { color: "#eb5757", ...body },
  });
  expect(sent.status).toBe(201);
  return Label.parse(sent.body);
}

async function names(workspace: Workspace, as: Credentials, path: string) {
  const sent = await send(workspace.app, "GET", path, { as });
  expect(sent.status).toBe(200);
  return (sent.body as { data: { name: string }[] }).data.map(
    (row) => row.name,
  );
}

describe("labels and label groups", () => {
  test("a project admin manages the project's labels, and only a workspace admin manages workspace-wide ones", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const eng = await createProject(workspace, mia.credentials, "ENG");
    const group = await createGroup(workspace, mia.credentials, {
      name: "Type",
      projectId: eng.id,
    });
    expect(group).toMatchObject({ projectId: eng.id, name: "Type" });
    const bug = await createLabel(workspace, mia.credentials, {
      name: "bug",
      projectId: eng.id,
      groupId: group.id,
    });
    expect(bug).toMatchObject({
      groupId: group.id,
      projectId: eng.id,
      color: "#eb5757",
    });
    for (const path of ["/api/v1/labels", "/api/v1/label-groups"]) {
      const refused = await send(workspace.app, "POST", path, {
        as: mia.credentials,
        body: { name: "Shared", color: "#eb5757" },
      });
      expect(refused.status).toBe(403);
    }
    const shared = await createLabel(workspace, workspace.admin, {
      name: "Shared",
    });
    expect(shared).toMatchObject({ groupId: null, projectId: null });
  });

  test("a workspace admin's token manages workspace-wide labels and groups only with the admin scope", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const limited = await personalToken(workspace, admin, [
      "read",
      "tasks:write",
    ]);
    const full = await personalToken(workspace, admin, [
      "tasks:write",
      "admin",
    ]);
    for (const path of ["/api/v1/labels", "/api/v1/label-groups"]) {
      const create = (as: Credentials, name: string) =>
        send(app, "POST", path, { as, body: { name, color: "#eb5757" } });
      expect((await create(limited, "Refused")).status).toBe(403);
      const created = await create(full, "Token");
      expect(created.status).toBe(201);
      expect((await create(admin, "Session")).status).toBe(201);
      const entry = `${path}/${(created.body as { id: string }).id}`;
      const rename = (as: Credentials) =>
        send(app, "PATCH", entry, { as, body: { name: "Renamed" } });
      expect((await rename(limited)).status).toBe(403);
      expect((await rename(full)).status).toBe(200);
    }
    expect(await names(workspace, limited, "/api/v1/labels")).toEqual([
      "Renamed",
      "Session",
    ]);
  });

  test("a list holds the workspace-wide entries, plus a visible project's when it is named", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const eng = await createProject(workspace, mia.credentials, "ENG");
    const ops = await createProject(workspace, workspace.admin, "OPS");
    await createGroup(workspace, mia.credentials, {
      name: "Area",
      projectId: eng.id,
    });
    await createGroup(workspace, workspace.admin, { name: "Kind" });
    await createGroup(workspace, workspace.admin, {
      name: "Team",
      projectId: ops.id,
    });
    await createLabel(workspace, mia.credentials, {
      name: "bug",
      projectId: eng.id,
    });
    await createLabel(workspace, workspace.admin, { name: "urgent" });
    await createLabel(workspace, workspace.admin, {
      name: "infra",
      projectId: ops.id,
    });
    const as = mia.credentials;
    expect(await names(workspace, as, "/api/v1/labels")).toEqual(["urgent"]);
    expect(await names(workspace, as, "/api/v1/labels?project=ENG")).toEqual([
      "bug",
      "urgent",
    ]);
    expect(await names(workspace, as, "/api/v1/label-groups")).toEqual([
      "Kind",
    ]);
    expect(
      await names(workspace, as, "/api/v1/label-groups?project=ENG"),
    ).toEqual(["Area", "Kind"]);
    for (const path of [
      "/api/v1/labels?project=OPS",
      "/api/v1/label-groups?project=OPS",
    ]) {
      const hidden = await send(workspace.app, "GET", path, { as });
      expect(hidden.status).toBe(404);
    }
  });

  test("a label belongs to the same project as its group", async () => {
    const workspace = await setUpWorkspace();
    const eng = await createProject(workspace, workspace.admin, "ENG");
    const engGroup = await createGroup(workspace, workspace.admin, {
      name: "Area",
      projectId: eng.id,
    });
    const sharedGroup = await createGroup(workspace, workspace.admin, {
      name: "Kind",
    });
    for (const body of [
      { groupId: engGroup.id },
      { groupId: sharedGroup.id, projectId: eng.id },
    ]) {
      const sent = await send(workspace.app, "POST", "/api/v1/labels", {
        as: workspace.admin,
        body: { name: "bug", color: "#eb5757", ...body },
      });
      expect(sent.status).toBe(422);
      expect(sent.body).toMatchObject({
        type: "urn:resolay:problem:label-scope-mismatch",
      });
    }
    const unknown = await send(workspace.app, "POST", "/api/v1/labels", {
      as: workspace.admin,
      body: {
        name: "bug",
        color: "#eb5757",
        groupId: "01938f7e-5d2a-7c4e-9f1a-2b3c4d5e6f70",
      },
    });
    expect(unknown.status).toBe(404);
  });

  async function groupOfAnotherTeam() {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await adminWhoIsNotAnOwner(workspace, "noah");
    const ops = await createProject(workspace, mia.credentials, "OPS");
    const eng = await createProject(workspace, noah.credentials, "ENG");
    const group = await createGroup(workspace, mia.credentials, {
      name: "Area",
      projectId: ops.id,
    });
    const own = await createLabel(workspace, noah.credentials, {
      name: "bug",
      projectId: eng.id,
    });
    const as = noah.credentials;
    const writes = [
      (groupId: string) =>
        send(workspace.app, "POST", "/api/v1/labels", {
          as,
          body: { name: "new", color: "#eb5757", projectId: eng.id, groupId },
        }),
      (groupId: string) =>
        send(workspace.app, "PATCH", `/api/v1/labels/${own.id}`, {
          as,
          body: { groupId },
        }),
    ];
    return { workspace, as, ops, group, writes };
  }

  test("a label group of a team the caller cannot see answers as an unknown group does, on create and on PATCH, also while its row is locked", async () => {
    const { workspace, group, writes } = await groupOfAnotherTeam();
    const held = await heldTransaction(workspace);
    await held.query("SELECT FROM label_group WHERE id = $1 FOR UPDATE", [
      group.id,
    ]);
    for (const write of writes) {
      const answer = write(group.id);
      settledBeforeTeardown(answer);
      await expect(
        untilWaitingOnALock(workspace, {
          waiters: [answer],
          blockedBy: held.pid,
        }),
      ).rejects.toThrow("finished without waiting");
      expect(refused(await answer, "not-found")).toEqual(
        refused(
          await write("01938f7e-5d2a-7c4e-9f1a-2b3c4d5e6f70"),
          "not-found",
        ),
      );
    }
  });

  test("a label group of a public team that a workspace admin has not joined is listed for them and answers label-scope-mismatch, on create and on PATCH", async () => {
    const { workspace, as, ops, group, writes } = await groupOfAnotherTeam();
    await workspace.pool.query(
      "UPDATE project SET visibility = 'public' WHERE id = $1",
      [ops.id],
    );
    expect(
      await names(workspace, as, "/api/v1/label-groups?project=OPS"),
    ).toEqual(["Area"]);
    for (const write of writes) {
      refused(await write(group.id), "label-scope-mismatch");
    }
  });

  const namedPaths = ["/api/v1/labels", "/api/v1/label-groups"] as const;

  function poster(workspace: Workspace) {
    return (path: string, body: object) =>
      send(workspace.app, "POST", path, {
        as: workspace.admin,
        body: path === "/api/v1/labels" ? { color: "#eb5757", ...body } : body,
      });
  }

  test.each(namedPaths)(
    "%s: two entries of one scope never share a name, and entries of two projects may",
    async (path) => {
      const workspace = await setUpWorkspace();
      const eng = await createProject(workspace, workspace.admin, "ENG");
      const ops = await createProject(workspace, workspace.admin, "OPS");
      const post = poster(workspace);
      expect((await post(path, { name: "Kind" })).status).toBe(201);
      refused(await post(path, { name: "Kind" }), "name-taken");
      expect(
        (await post(path, { name: "Area", projectId: eng.id })).status,
      ).toBe(201);
      refused(
        await post(path, { name: "Area", projectId: eng.id }),
        "name-taken",
      );
      expect(
        (await post(path, { name: "Area", projectId: ops.id })).status,
      ).toBe(201);
    },
  );

  test.each(namedPaths)(
    "%s: a project entry cannot take a workspace-wide entry's name, and a workspace-wide entry cannot take any project's",
    async (path) => {
      const workspace = await setUpWorkspace();
      const eng = await createProject(workspace, workspace.admin, "ENG");
      const post = poster(workspace);
      expect((await post(path, { name: "Kind" })).status).toBe(201);
      refused(
        await post(path, { name: "Kind", projectId: eng.id }),
        "name-taken",
      );
      expect(
        (await post(path, { name: "Area", projectId: eng.id })).status,
      ).toBe(201);
      refused(await post(path, { name: "Area" }), "name-taken");
    },
  );

  test.each(namedPaths)(
    "%s: a rename across scopes is refused the same way",
    async (path) => {
      const workspace = await setUpWorkspace();
      const eng = await createProject(workspace, workspace.admin, "ENG");
      const post = poster(workspace);
      const wide = (await post(path, { name: "Kind" })).body as { id: string };
      const local = (await post(path, { name: "Area", projectId: eng.id }))
        .body as { id: string };
      const rename = (id: string, name: string) =>
        send(workspace.app, "PATCH", `${path}/${id}`, {
          as: workspace.admin,
          body: { name },
        });
      refused(await rename(local.id, "Kind"), "name-taken");
      refused(await rename(wide.id, "Area"), "name-taken");
    },
  );

  test.each(namedPaths)(
    "%s: a workspace-wide entry and a project entry of one name, created at once, never both commit",
    async (path) => {
      const workspace = await setUpWorkspace();
      const projects = await Promise.all(
        ["ENG", "OPS", "WEB"].map((key) =>
          createProject(workspace, workspace.admin, key),
        ),
      );
      const post = poster(workspace);
      for (let round = 0; round < 5; round += 1) {
        const name = `Race ${round}`;
        const sent = await Promise.all([
          post(path, { name }),
          ...projects.map((project) =>
            post(path, { name, projectId: project.id }),
          ),
        ]);
        const [wide, ...local] = sent.map((each) => each.status);
        expect(sent.every((each) => [201, 409].includes(each.status))).toBe(
          true,
        );
        expect(
          wide === 201
            ? local.every((status) => status === 409)
            : local.every((status) => status === 201),
        ).toBe(true);
      }
    },
  );

  test("label and group writes append events that carry the project and the previous values", async () => {
    const workspace = await setUpWorkspace();
    const eng = await createProject(workspace, workspace.admin, "ENG");
    const as = workspace.admin;
    const group = await createGroup(workspace, as, {
      name: "Area",
      projectId: eng.id,
    });
    await send(workspace.app, "PATCH", `/api/v1/label-groups/${group.id}`, {
      as,
      body: { name: "Component" },
    });
    const bug = await createLabel(workspace, as, {
      name: "bug",
      projectId: eng.id,
    });
    const renamed = await send(
      workspace.app,
      "PATCH",
      `/api/v1/labels/${bug.id}`,
      { as, body: { name: "defect", color: "#f2994a" } },
    );
    expect(renamed.body).toMatchObject({ name: "defect", color: "#f2994a" });
    const moved = await send(
      workspace.app,
      "PATCH",
      `/api/v1/labels/${bug.id}`,
      { as, body: { groupId: group.id } },
    );
    expect(moved.body).toMatchObject({ groupId: group.id });
    const deleted = await send(
      workspace.app,
      "DELETE",
      `/api/v1/labels/${bug.id}`,
      { as },
    );
    expect(deleted.status).toBe(204);
    expect(await names(workspace, as, "/api/v1/labels?project=ENG")).toEqual(
      [],
    );
    const sent = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=label.*,label_group.*",
      { as },
    );
    const appended = EventsPage.parse(sent.body).data;
    expect(
      appended.map((event) => [
        event.type,
        event.projectId,
        "previous" in event.data ? event.data.previous : null,
      ]),
    ).toEqual([
      ["label_group.created", eng.id, null],
      ["label_group.updated", eng.id, { name: "Area" }],
      ["label.created", eng.id, null],
      ["label.updated", eng.id, { name: "bug", color: "#eb5757" }],
      ["label.updated", eng.id, { groupId: null }],
      ["label.deleted", eng.id, null],
    ]);
  });

  test("a plain member reads the project's labels and gets 403 on writes, and a non-member gets 404", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    const eng = await createProject(workspace, workspace.admin, "ENG");
    await setMember(workspace, "ENG", mia.id);
    const group = await createGroup(workspace, workspace.admin, {
      name: "Area",
      projectId: eng.id,
    });
    const bug = await createLabel(workspace, workspace.admin, {
      name: "bug",
      projectId: eng.id,
    });
    expect(
      await names(workspace, mia.credentials, "/api/v1/labels?project=ENG"),
    ).toEqual(["bug"]);
    const writes: [string, string, unknown?][] = [
      [
        "POST",
        "/api/v1/labels",
        { name: "x", color: "#eb5757", projectId: eng.id },
      ],
      ["POST", "/api/v1/label-groups", { name: "x", projectId: eng.id }],
      ["PATCH", `/api/v1/labels/${bug.id}`, { name: "x" }],
      ["PATCH", `/api/v1/label-groups/${group.id}`, { name: "x" }],
      ["DELETE", `/api/v1/labels/${bug.id}`],
    ];
    for (const [as, expected] of [
      [mia.credentials, 403],
      [noah.credentials, 404],
    ] as const) {
      for (const [method, path, body] of writes) {
        const sent = await send(workspace.app, method, path, { as, body });
        expect([method, path, sent.status]).toEqual([method, path, expected]);
      }
    }
  });
});

describe("labels on tasks", () => {
  async function labelledWorkspace() {
    const workspace = await setUpWorkspace();
    const project = await createProject(workspace, workspace.admin, "ENG");
    const label = (name: string, groupId?: string) =>
      createLabel(workspace, workspace.admin, {
        name,
        projectId: project.id,
        ...(groupId === undefined ? {} : { groupId }),
      });
    const task = (title: string, labelIds: string[]) =>
      newTask(workspace, workspace.admin, {
        projectId: project.id,
        title,
        labelIds,
      });
    const move = (id: string, groupId: string | null) =>
      send(workspace.app, "PATCH", `/api/v1/labels/${id}`, {
        as: workspace.admin,
        body: { groupId },
      });
    return { workspace, project, label, task, move };
  }

  test("deleting a label removes it from every task through a task write with history and task.updated, then deletes it", async () => {
    const { workspace, label, task } = await labelledWorkspace();
    const bug = await label("bug");
    const chore = await label("chore");
    const both = await task("Both", [bug.id, chore.id]);
    const onlyBug = await task("Only bug", [bug.id]);
    const neither = await task("Neither", [chore.id]);
    const from = await lastSeq(workspace);

    const sent = await send(
      workspace.app,
      "DELETE",
      `/api/v1/labels/${bug.id}`,
      {
        as: workspace.admin,
      },
    );
    expect(sent.status).toBe(204);
    expect(
      (await readTask(workspace, workspace.admin, both.id)).labelIds,
    ).toEqual([chore.id]);
    expect(
      (await readTask(workspace, workspace.admin, onlyBug.id)).labelIds,
    ).toEqual([]);
    expect(
      (await readTask(workspace, workspace.admin, neither.id)).version,
    ).toBe(1);
    expect(await storedRows(workspace, "task_change", both.id)).toBe(2);
    const events = await eventsAfter(workspace, from, "task.*,label.*");
    expect(events.map((event) => [event.type, event.subject.id])).toEqual([
      ["task.updated", both.id],
      ["task.updated", onlyBug.id],
      ["label.deleted", bug.id],
    ]);
    expect(events[0]).toMatchObject({
      data: { previous: { labelIds: [bug.id, chore.id].sort() } },
    });
  });

  test("moving a label into a group moves its task labels along, so the group's one-label rule covers them", async () => {
    const { workspace, project, label, task, move } = await labelledWorkspace();
    const size = await createGroup(workspace, workspace.admin, {
      name: "Size",
      projectId: project.id,
    });
    const small = await label("small", size.id);
    const large = await label("large");
    const sized = await task("Sized", [large.id]);
    const sent = await move(large.id, size.id);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(Label.parse(sent.body).groupId).toBe(size.id);
    const refusedWrite = await send(
      workspace.app,
      "PATCH",
      `/api/v1/tasks/${sized.id}`,
      { as: workspace.admin, body: { labelIds: [large.id, small.id] } },
    );
    expect(refusedWrite.body).toMatchObject({
      type: "urn:resolay:problem:labels-share-group",
    });
    const { rows } = await workspace.pool.query<{ group_id: string | null }>(
      "SELECT group_id FROM task_label WHERE task_id = $1 AND label_id = $2",
      [sized.id, large.id],
    );
    expect(rows).toEqual([{ group_id: size.id }]);

    expect((await move(large.id, null)).status).toBe(200);
    const { rows: ungrouped } = await workspace.pool.query<{
      group_id: string | null;
    }>("SELECT group_id FROM task_label WHERE label_id = $1", [large.id]);
    expect(ungrouped).toEqual([{ group_id: null }]);
  });

  test("moving a label into a group is refused with labels-would-share-group, naming the tasks that already carry a label of the group", async () => {
    const { workspace, project, label, task, move } = await labelledWorkspace();
    const size = await createGroup(workspace, workspace.admin, {
      name: "Size",
      projectId: project.id,
    });
    const small = await label("small", size.id);
    const large = await label("large");
    const crowded = await task("Crowded", [small.id, large.id]);
    await task("Fine", [large.id]);
    const sent = await move(large.id, size.id);
    expect(sent.status).toBe(409);
    expect(sent.body).toMatchObject({
      type: "urn:resolay:problem:labels-would-share-group",
      tasks: [crowded.identifier],
    });
    const after = await send(
      workspace.app,
      "GET",
      "/api/v1/labels?project=ENG",
      {
        as: workspace.admin,
      },
    );
    expect(
      (after.body as { data: Label[] }).data.find((row) => row.id === large.id)
        ?.groupId,
    ).toBeNull();
  });

  test("tasks gaining a label while it is deleted either get it first and lose it, or are refused, and nothing deadlocks", async () => {
    const { workspace, label, task } = await labelledWorkspace();
    for (let round = 0; round < 5; round += 1) {
      const doomed = await label(`doomed-${round}`);
      const keeper = await label(`keeper-${round}`);
      const tasks = await Promise.all(
        Array.from({ length: 8 }, (_, i) => task(`Task ${round}-${i}`, [])),
      );
      const answers = await Promise.all([
        ...tasks.map((target) =>
          send(workspace.app, "PATCH", `/api/v1/tasks/${target.id}`, {
            as: workspace.admin,
            body: { labelIds: [doomed.id, keeper.id] },
          }),
        ),
        send(workspace.app, "DELETE", `/api/v1/labels/${doomed.id}`, {
          as: workspace.admin,
        }),
      ]);
      expect(answers.map((sent) => sent.status)).toSatisfy(
        (statuses: number[]) =>
          statuses.every((status) => [200, 204, 422].includes(status)),
      );
      const { rows } = await workspace.pool.query(
        "SELECT 1 FROM task_label WHERE label_id = $1",
        [doomed.id],
      );
      expect(rows).toEqual([]);
    }
  }, 20_000);

  test("assigning labels in bulk locks their groups in group ID order", async () => {
    const { workspace, project, label, task } = await labelledWorkspace();
    const create = (name: string) =>
      createGroup(workspace, workspace.admin, {
        projectId: project.id,
        name,
      });
    const first = await create("Kind");
    const second = await create("Area");
    const a = await label("Navigation", second.id);
    const b = await label("Bug", first.id);
    expect(first.id < second.id && a.id < b.id).toBe(true);
    const item = await task("Work", []);
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM label_group WHERE id = $1 FOR UPDATE", [
      first.id,
    ]);
    const pending = patchTask(workspace, workspace.admin, item.id, {
      labelIds: [a.id, b.id],
    });
    settledBeforeTeardown(pending);
    await untilWaitingOnALock(workspace, {
      waiters: [pending],
      blockedBy: gate.pid,
    });
    await gate.query(
      "SELECT FROM label_group WHERE id = $1 FOR UPDATE NOWAIT",
      [second.id],
    );
    await gate.end("COMMIT");
    expect((await pending).status).toBe(200);
  }, 30000);

  test("a label moves only into a group of its own scope", async () => {
    const { workspace, label, move } = await labelledWorkspace();
    const workspaceGroup = await createGroup(workspace, workspace.admin, {
      name: "Everywhere",
    });
    const bug = await label("bug");
    const mismatch = await move(bug.id, workspaceGroup.id);
    expect([mismatch.status, mismatch.body]).toMatchObject([
      422,
      { type: "urn:resolay:problem:label-scope-mismatch" },
    ]);
    const unknown = await move(bug.id, "01938f7e-5d2a-7c4e-9f1a-2b3c4d5e6f70");
    expect(unknown.status).toBe(404);
  });
});

describe("converting project labels into a workspace-wide label", () => {
  const sorted = (ids: readonly string[]) => [...ids].sort();

  async function twoProjects(joined = true) {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin", "ada@example.test");
    const eng = await createProject(workspace, workspace.admin, "ENG");
    const ops = await createProject(workspace, workspace.admin, "OPS");
    if (joined) {
      await setMember(workspace, eng.key, ada.id);
      await setMember(workspace, ops.key, ada.id);
    }
    const projectLabel = (projectId: string, name: string) =>
      createLabel(workspace, workspace.admin, { name, projectId });
    const task = (projectId: string, title: string, labelIds: string[]) =>
      newTask(workspace, workspace.admin, { projectId, title, labelIds });
    const createWide = (body: Record<string, unknown>) =>
      send(workspace.app, "POST", "/api/v1/labels", {
        as: ada.credentials,
        body: { color: "#2f80ed", ...body },
      });
    const labelIdsOf = async (key: string) => {
      const sent = await send(
        workspace.app,
        "GET",
        `/api/v1/labels?project=${key}`,
        { as: workspace.admin },
      );
      expect(sent.status).toBe(200);
      return sorted(
        page(Label)
          .parse(sent.body)
          .data.map(({ id }) => id),
      );
    };
    const historyOf = async (ref: string) => {
      const sent = await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${ref}/timeline`,
        { as: workspace.admin },
      );
      expect(sent.status).toBe(200);
      return (sent.body as { data: unknown[] }).data
        .map((item) => TimelineItem.parse(item))
        .flatMap((item) => (item.kind === "change" ? [item.change] : []));
    };
    return {
      workspace,
      ada,
      eng,
      ops,
      projectLabel,
      task,
      createWide,
      labelIdsOf,
      historyOf,
    };
  }

  test("creating a workspace label with replaceProjectLabels replaces same-name project labels on every task", async () => {
    const {
      workspace,
      ada,
      eng,
      ops,
      projectLabel,
      task,
      createWide,
      labelIdsOf,
      historyOf,
    } = await twoProjects();
    const engBug = await projectLabel(eng.id, "bug");
    const opsBug = await projectLabel(ops.id, "bug");
    const chore = await projectLabel(eng.id, "chore");
    const both = await task(eng.id, "Both", [engBug.id, chore.id]);
    const engOnly = await task(eng.id, "Only bug", [engBug.id]);
    const opsOnly = await task(ops.id, "Ops bug", [opsBug.id]);
    const archived = await task(ops.id, "Archived bug", [opsBug.id]);
    expect(
      (await taskAction(workspace, workspace.admin, archived.id, "archive"))
        .status,
    ).toBe(200);
    const untouched = await task(eng.id, "Chore", [chore.id]);
    const converted = [both, engOnly, opsOnly, archived];
    const historyLengths = new Map<string, number>();
    for (const { id } of converted) {
      historyLengths.set(id, (await historyOf(id)).length);
    }
    const from = await lastSeq(workspace);

    const sent = await createWide({ name: "bug", replaceProjectLabels: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const bug = Label.parse(sent.body);
    expect(bug).toMatchObject({ name: "bug", projectId: null, groupId: null });

    const labelsAfter = new Map([
      [both.id, sorted([chore.id, bug.id])],
      [engOnly.id, [bug.id]],
      [opsOnly.id, [bug.id]],
      [archived.id, [bug.id]],
    ]);
    for (const { id, labelIds } of converted) {
      expect((await readTask(workspace, workspace.admin, id)).labelIds).toEqual(
        labelsAfter.get(id),
      );
      const history = await historyOf(id);
      expect(history).toHaveLength((historyLengths.get(id) ?? 0) + 1);
      expect(history.at(-1)).toMatchObject({
        actorId: ada.id,
        changes: {
          labelIds: { from: sorted(labelIds), to: labelsAfter.get(id) },
        },
      });
    }
    expect(
      (await readTask(workspace, workspace.admin, untouched.id)).version,
    ).toBe(1);

    const events = await eventsAfter(workspace, from, "task.*,label.*");
    expect(events.map((event) => [event.type, event.actor.id])).toEqual([
      ["label.created", ada.id],
      ...converted.map(() => ["task.updated", ada.id]),
      ["label.deleted", ada.id],
      ["label.deleted", ada.id],
    ]);
    expect(events[0]?.subject.id).toBe(bug.id);
    expect(
      new Map(
        eventsOfType(events, "task.updated").map((event) => [
          event.subject.id,
          event.data.previous.labelIds,
        ]),
      ),
    ).toEqual(new Map(converted.map(({ id, labelIds }) => [id, labelIds])));
    expect(
      sorted(
        eventsOfType(events, "label.deleted").map((event) => event.subject.id),
      ),
    ).toEqual(sorted([engBug.id, opsBug.id]));

    expect(await labelIdsOf("ENG")).toEqual(sorted([chore.id, bug.id]));
    expect(await labelIdsOf("OPS")).toEqual([bug.id]);
  });

  test("creating a workspace label whose name project labels use is refused without replaceProjectLabels, and the problem says conversion is possible without naming any project", async () => {
    const { workspace, eng, ops, projectLabel, task, createWide, labelIdsOf } =
      await twoProjects();
    const engBug = await projectLabel(eng.id, "bug");
    const opsBug = await projectLabel(ops.id, "bug");
    const carrier = await task(eng.id, "Bug", [engBug.id]);
    const from = await lastSeq(workspace);

    for (const body of [
      { name: "bug" },
      { name: "bug", replaceProjectLabels: false },
    ]) {
      const problem = refused(await createWide(body), "name-taken");
      expect(problem.detail).toEqual(
        expect.stringContaining("replaceProjectLabels: true"),
      );
      const text = JSON.stringify(problem);
      for (const hidden of [eng, ops].flatMap(({ id, key, name }) => [
        id,
        key,
        name,
      ])) {
        expect(text).not.toContain(hidden);
      }
      for (const hidden of [engBug.id, opsBug.id, carrier.identifier]) {
        expect(text).not.toContain(hidden);
      }
    }

    expect(
      (await readTask(workspace, workspace.admin, carrier.id)).labelIds,
    ).toEqual([engBug.id]);
    expect(await labelIdsOf("ENG")).toEqual([engBug.id]);
    expect(await labelIdsOf("OPS")).toEqual([opsBug.id]);
    expect(await eventsAfter(workspace, from, "task.*,label.*")).toEqual([]);
  });

  test("replaceProjectLabels refuses the whole conversion when a task would carry two labels of the new label's group", async () => {
    const { workspace, eng, ops, projectLabel, task, createWide, labelIdsOf } =
      await twoProjects();
    const size = await createGroup(workspace, workspace.admin, {
      name: "Size",
    });
    const small = await createLabel(workspace, workspace.admin, {
      name: "small",
      groupId: size.id,
    });
    const engLarge = await projectLabel(eng.id, "large");
    const opsLarge = await projectLabel(ops.id, "large");
    const crowded = await task(eng.id, "Crowded", [small.id, engLarge.id]);
    const fine = await task(ops.id, "Fine", [opsLarge.id]);
    await task(ops.id, "Small only", [small.id]);
    const from = await lastSeq(workspace);

    const sent = await createWide({
      name: "large",
      groupId: size.id,
      replaceProjectLabels: true,
    });
    expect(refused(sent, "labels-would-share-group")).toMatchObject({
      tasks: [crowded.identifier],
    });

    expect(
      (await readTask(workspace, workspace.admin, crowded.id)).labelIds,
    ).toEqual(sorted([small.id, engLarge.id]));
    expect(
      (await readTask(workspace, workspace.admin, fine.id)).labelIds,
    ).toEqual([opsLarge.id]);
    expect(await labelIdsOf("ENG")).toEqual(sorted([small.id, engLarge.id]));
    expect(await labelIdsOf("OPS")).toEqual(sorted([small.id, opsLarge.id]));
    expect(await eventsAfter(workspace, from, "task.*,label.*")).toEqual([]);
  });

  test("labels-would-share-group names the tasks the caller can read and counts the others", async () => {
    const { workspace, ada, eng, ops, task } = await twoProjects(false);
    await storeAsAdminNotOwner(workspace, ada.id);
    await setMember(workspace, "ENG", ada.id);
    const size = await createGroup(workspace, workspace.admin, {
      name: "Size",
    });
    const small = await createLabel(workspace, workspace.admin, {
      name: "small",
      groupId: size.id,
    });
    const large = await createLabel(workspace, workspace.admin, {
      name: "large",
    });
    const crowded = [];
    for (const projectId of [eng.id, ops.id, ops.id]) {
      crowded.push(await task(projectId, "Crowded", [small.id, large.id]));
    }
    const move = (as: Credentials) =>
      send(workspace.app, "PATCH", `/api/v1/labels/${large.id}`, {
        as,
        body: { groupId: size.id },
      });
    expect(
      refused(await move(ada.credentials), "labels-would-share-group"),
    ).toMatchObject({ tasks: ["ENG-1"], hiddenTaskCount: 2 });
    expect(
      refused(await move(workspace.admin), "labels-would-share-group"),
    ).toMatchObject({
      tasks: crowded.map(({ identifier }) => identifier),
      hiddenTaskCount: 0,
    });
  });

  test("replaceProjectLabels is refused until the caller can manage each team whose label it converts", async () => {
    const { workspace, ada, eng, ops, projectLabel, createWide, labelIdsOf } =
      await twoProjects(false);
    await storeAsAdminNotOwner(workspace, ada.id);
    await setMember(workspace, "ENG", ada.id);
    const engBug = await projectLabel(eng.id, "bug");
    const opsBug = await projectLabel(ops.id, "bug");
    const defect = await createLabel(workspace, ada.credentials, {
      name: "defect",
    });
    const from = await lastSeq(workspace);
    const rename = () =>
      send(workspace.app, "PATCH", `/api/v1/labels/${defect.id}`, {
        as: ada.credentials,
        body: { name: "bug", replaceProjectLabels: true },
      });
    refused(await createWide({ name: "bug" }), "name-taken");
    refused(
      await createWide({ name: "bug", replaceProjectLabels: true }),
      "forbidden",
    );
    refused(await rename(), "forbidden");
    expect(await eventsAfter(workspace, from, "task.*,label.*")).toEqual([]);
    expect(await labelIdsOf("ENG")).toContain(engBug.id);
    expect(await labelIdsOf("OPS")).toContain(opsBug.id);

    await setMember(workspace, "OPS", ada.id);
    expect((await rename()).status).toBe(200);
    expect(await labelIdsOf("ENG")).toEqual([defect.id]);
    expect(await labelIdsOf("OPS")).toEqual([defect.id]);
  });

  test("converting labels held by a deleted team explains the conflict without naming the team", async () => {
    const { workspace, ada, eng, ops, projectLabel, createWide, labelIdsOf } =
      await twoProjects();
    const local = await projectLabel(eng.id, "bug");
    await projectLabel(ops.id, "bug");
    const wide = await createLabel(workspace, workspace.admin, {
      name: "defect",
    });
    const path = `/api/v1/teams/${ops.key}/delete`;
    const preview = await send(
      workspace.app,
      "GET",
      `/api/v1/teams/${ops.key}/deletion-preview`,
      {
        as: workspace.admin,
      },
    );
    const { token } = TeamDeletionPreview.parse(preview.body);
    const deleted = await send(workspace.app, "POST", path, {
      as: workspace.admin,
      body: { key: ops.key, token },
      headers: { "idempotency-key": randomUUID() },
    });
    expect(deleted.status, deleted.text).toBe(200);
    const from = await lastSeq(workspace);
    const body = { name: "bug", replaceProjectLabels: true };
    for (const result of [
      await createWide(body),
      await send(workspace.app, "PATCH", `/api/v1/labels/${wide.id}`, {
        as: ada.credentials,
        body,
      }),
    ]) {
      expect(refused(result, "name-taken").detail).toBe(
        "A team that is hidden from you has a label with this name. Rename this label first.",
      );
      expect(result.text).not.toContain(ops.id);
      expect(result.text).not.toContain(ops.name);
    }
    expect(await labelIdsOf(eng.key)).toEqual(sorted([local.id, wide.id]));
    expect(await eventsAfter(workspace, from, "task.*,label.*")).toEqual([]);
  });

  test("replaceProjectLabels leaves project labels of other names alone", async () => {
    const { workspace, eng, ops, projectLabel, task, createWide, labelIdsOf } =
      await twoProjects();
    const engBug = await projectLabel(eng.id, "bug");
    const bugs = await projectLabel(eng.id, "bugs");
    const capitalBug = await projectLabel(ops.id, "Bug");
    const carriers = [
      await task(eng.id, "Bugs", [bugs.id]),
      await task(ops.id, "Capital bug", [capitalBug.id]),
    ];

    const sent = await createWide({ name: "bug", replaceProjectLabels: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const bug = Label.parse(sent.body);

    expect(await labelIdsOf("ENG")).toEqual(sorted([bugs.id, bug.id]));
    expect(await labelIdsOf("OPS")).toEqual(sorted([capitalBug.id, bug.id]));
    expect(await labelIdsOf("ENG")).not.toContain(engBug.id);
    for (const { id, labelIds } of carriers) {
      expect(await readTask(workspace, workspace.admin, id)).toMatchObject({
        labelIds,
        version: 1,
      });
    }
  });

  test("a workspace label whose name another workspace label uses is refused even with replaceProjectLabels", async () => {
    const { workspace, createWide, labelIdsOf } = await twoProjects();
    const first = await createWide({ name: "bug" });
    expect(first.status).toBe(201);
    const from = await lastSeq(workspace);

    const problem = refused(
      await createWide({ name: "bug", replaceProjectLabels: true }),
      "name-taken",
    );
    expect(problem.detail).toBeUndefined();
    expect(await labelIdsOf("ENG")).toEqual([Label.parse(first.body).id]);
    expect(await eventsAfter(workspace, from, "label.*")).toEqual([]);
  });

  test("a project label taking a workspace label's name stays name-taken", async () => {
    const { workspace, eng, createWide, labelIdsOf } = await twoProjects();
    const wide = Label.parse((await createWide({ name: "bug" })).body);

    const sent = await send(workspace.app, "POST", "/api/v1/labels", {
      as: workspace.admin,
      body: {
        name: "bug",
        color: "#eb5757",
        projectId: eng.id,
        replaceProjectLabels: true,
      },
    });
    expect(refused(sent, "name-taken").detail).toBeUndefined();
    expect(await labelIdsOf("ENG")).toEqual([wide.id]);
  });

  test("renaming a workspace label with replaceProjectLabels replaces same-name project labels on every task", async () => {
    const {
      workspace,
      ada,
      eng,
      ops,
      projectLabel,
      task,
      labelIdsOf,
      historyOf,
    } = await twoProjects();
    const size = await createGroup(workspace, workspace.admin, {
      name: "Size",
    });
    const wide = await createLabel(workspace, workspace.admin, {
      name: "defect",
      groupId: size.id,
    });
    const engBug = await projectLabel(eng.id, "bug");
    const opsBug = await projectLabel(ops.id, "bug");
    const chore = await projectLabel(eng.id, "chore");
    const both = await task(eng.id, "Defect and bug", [wide.id, engBug.id]);
    const withChore = await task(eng.id, "Bug and chore", [
      engBug.id,
      chore.id,
    ]);
    const opsOnly = await task(ops.id, "Ops bug", [opsBug.id]);
    const archived = await task(ops.id, "Archived bug", [opsBug.id]);
    expect(
      (await taskAction(workspace, workspace.admin, archived.id, "archive"))
        .status,
    ).toBe(200);
    const untouched = await task(eng.id, "Defect only", [wide.id]);
    const converted = [both, withChore, opsOnly, archived];
    const historyLengths = new Map<string, number>();
    for (const { id } of converted) {
      historyLengths.set(id, (await historyOf(id)).length);
    }
    const from = await lastSeq(workspace);

    const sent = await send(
      workspace.app,
      "PATCH",
      `/api/v1/labels/${wide.id}`,
      {
        as: ada.credentials,
        body: { name: "bug", replaceProjectLabels: true },
      },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(Label.parse(sent.body)).toEqual({ ...wide, name: "bug" });

    const labelsAfter = new Map([
      [both.id, [wide.id]],
      [withChore.id, sorted([chore.id, wide.id])],
      [opsOnly.id, [wide.id]],
      [archived.id, [wide.id]],
    ]);
    for (const { id, labelIds } of converted) {
      expect((await readTask(workspace, workspace.admin, id)).labelIds).toEqual(
        labelsAfter.get(id),
      );
      const history = await historyOf(id);
      expect(history).toHaveLength((historyLengths.get(id) ?? 0) + 1);
      expect(history.at(-1)).toMatchObject({
        actorId: ada.id,
        changes: {
          labelIds: { from: sorted(labelIds), to: labelsAfter.get(id) },
        },
      });
    }
    expect(
      (await readTask(workspace, workspace.admin, untouched.id)).version,
    ).toBe(1);

    const events = await eventsAfter(workspace, from, "task.*,label.*");
    expect(events.map((event) => [event.type, event.actor.id])).toEqual([
      ["label.updated", ada.id],
      ...converted.map(() => ["task.updated", ada.id]),
      ["label.deleted", ada.id],
      ["label.deleted", ada.id],
    ]);
    expect(events[0]?.subject.id).toBe(wide.id);
    expect(
      new Map(
        eventsOfType(events, "task.updated").map((event) => [
          event.subject.id,
          event.data.previous.labelIds,
        ]),
      ),
    ).toEqual(new Map(converted.map(({ id, labelIds }) => [id, labelIds])));
    expect(
      sorted(
        eventsOfType(events, "label.deleted").map((event) => event.subject.id),
      ),
    ).toEqual(sorted([engBug.id, opsBug.id]));

    expect(await labelIdsOf("ENG")).toEqual(sorted([chore.id, wide.id]));
    expect(await labelIdsOf("OPS")).toEqual([wide.id]);
  });

  test("renaming a workspace label onto project labels' name without replaceProjectLabels is refused and says conversion is possible", async () => {
    const { workspace, eng, ops, projectLabel, task, createWide, labelIdsOf } =
      await twoProjects();
    const engBug = await projectLabel(eng.id, "bug");
    const opsBug = await projectLabel(ops.id, "bug");
    const carrier = await task(eng.id, "Bug", [engBug.id]);
    const wide = Label.parse((await createWide({ name: "defect" })).body);
    const from = await lastSeq(workspace);

    for (const body of [
      { name: "bug" },
      { name: "bug", replaceProjectLabels: false },
    ]) {
      const sent = await send(
        workspace.app,
        "PATCH",
        `/api/v1/labels/${wide.id}`,
        { as: workspace.admin, body },
      );
      const problem = refused(sent, "name-taken");
      expect(problem.detail).toEqual(
        expect.stringContaining("replaceProjectLabels: true"),
      );
      const text = JSON.stringify(problem);
      for (const hidden of [eng, ops].flatMap(({ id, key, name }) => [
        id,
        key,
        name,
      ])) {
        expect(text).not.toContain(hidden);
      }
      for (const hidden of [engBug.id, opsBug.id, carrier.identifier]) {
        expect(text).not.toContain(hidden);
      }
    }

    expect(
      (await readTask(workspace, workspace.admin, carrier.id)).labelIds,
    ).toEqual([engBug.id]);
    expect(await labelIdsOf("ENG")).toEqual(sorted([engBug.id, wide.id]));
    expect(await labelIdsOf("OPS")).toEqual(sorted([opsBug.id, wide.id]));
    expect(await eventsAfter(workspace, from, "task.*,label.*")).toEqual([]);
  });

  test("renaming a workspace label with replaceProjectLabels refuses the whole conversion when a task would carry two labels of its group", async () => {
    const { workspace, eng, ops, projectLabel, task, labelIdsOf } =
      await twoProjects();
    const size = await createGroup(workspace, workspace.admin, {
      name: "Size",
    });
    const small = await createLabel(workspace, workspace.admin, {
      name: "small",
      groupId: size.id,
    });
    const grouped = await createLabel(workspace, workspace.admin, {
      name: "big",
      groupId: size.id,
    });
    const ungrouped = await createLabel(workspace, workspace.admin, {
      name: "huge",
    });
    const engLarge = await projectLabel(eng.id, "large");
    const opsLarge = await projectLabel(ops.id, "large");
    const crowded = await task(eng.id, "Crowded", [small.id, engLarge.id]);
    const fine = await task(ops.id, "Fine", [opsLarge.id]);
    const from = await lastSeq(workspace);

    for (const [target, body] of [
      [grouped, { name: "large", replaceProjectLabels: true }],
      [
        ungrouped,
        { name: "large", groupId: size.id, replaceProjectLabels: true },
      ],
    ] as const) {
      const sent = await send(
        workspace.app,
        "PATCH",
        `/api/v1/labels/${target.id}`,
        { as: workspace.admin, body },
      );
      expect(refused(sent, "labels-would-share-group")).toMatchObject({
        tasks: [crowded.identifier],
      });
    }

    expect(
      (await readTask(workspace, workspace.admin, crowded.id)).labelIds,
    ).toEqual(sorted([small.id, engLarge.id]));
    expect(
      (await readTask(workspace, workspace.admin, fine.id)).labelIds,
    ).toEqual([opsLarge.id]);
    expect(await labelIdsOf("OPS")).toEqual(
      sorted([small.id, grouped.id, ungrouped.id, opsLarge.id]),
    );
    expect(await eventsAfter(workspace, from, "task.*,label.*")).toEqual([]);
  });

  test("a conversion and an assignment take the group before the task", async () => {
    const { workspace, eng, projectLabel, task } = await twoProjects();
    const { admin, app } = workspace;
    const local = await projectLabel(eng.id, "Bug");
    const wide = await createLabel(workspace, admin, { name: "Defect" });
    const group = await createGroup(workspace, admin, { name: "Kind" });
    const other = await createLabel(workspace, admin, {
      name: "Request",
      groupId: group.id,
    });
    const item = await task(eng.id, "Work", [local.id]);
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM label_group WHERE id = $1 FOR UPDATE", [
      group.id,
    ]);
    const [converted, assigned] = await runInLockOrder(
      workspace,
      gate,
      () =>
        send(app, "PATCH", `/api/v1/labels/${wide.id}`, {
          as: admin,
          body: {
            name: local.name,
            groupId: group.id,
            replaceProjectLabels: true,
          },
        }),
      () => patchTask(workspace, admin, item.id, { labelIds: [other.id] }),
    );
    expect([converted.status, assigned.status]).toEqual([200, 200]);
    expect((await readTask(workspace, admin, item.id)).labelIds).toEqual([
      other.id,
    ]);
  }, 30000);

  test.each(["assignment", "conversion"])(
    "converting labels while assigning both to a task with %s first",
    async (first) => {
      const { workspace, eng, projectLabel, task } = await twoProjects();
      const { admin, app } = workspace;
      const local = await projectLabel(eng.id, "Bug");
      const wide = await createLabel(workspace, admin, { name: "Defect" });
      expect(local.id < wide.id).toBe(true);
      const group = await createGroup(workspace, admin, { name: "Kind" });
      const item = await task(eng.id, "Work", []);
      const assign = () =>
        patchTask(workspace, admin, item.id, {
          labelIds: [wide.id, local.id],
        });
      const convert = () =>
        send(app, "PATCH", `/api/v1/labels/${wide.id}`, {
          as: admin,
          body: {
            name: local.name,
            groupId: group.id,
            replaceProjectLabels: true,
          },
        });
      const gate = await heldTransaction(workspace);
      await gate.query("SELECT FROM label WHERE id = $1 FOR UPDATE", [
        local.id,
      ]);
      const assigning = first === "assignment";
      const answers = await runInLockOrder(
        workspace,
        gate,
        assigning ? assign : convert,
        assigning ? convert : assign,
      );
      const assigned = answers[assigning ? 0 : 1];
      const converted = answers[assigning ? 1 : 0];
      expect(converted.status, converted.text).toBe(200);
      expect(converted.body).toMatchObject({
        name: local.name,
        groupId: group.id,
      });
      if (assigning) expect(assigned.status, assigned.text).toBe(200);
      else
        expect(refused(assigned, "label-not-in-project")).toMatchObject({
          labelIds: [local.id],
        });
      expect((await readTask(workspace, admin, item.id)).labelIds).toEqual(
        assigning ? [wide.id] : [],
      );
    },
    30000,
  );

  test("tasks gaining a project label while a workspace label is renamed onto its name with replaceProjectLabels end with the workspace label or are refused, and nothing deadlocks", async () => {
    const { workspace, eng, projectLabel, task } = await twoProjects();
    for (let round = 0; round < 5; round += 1) {
      const doomed = await projectLabel(eng.id, `bug-${round}`);
      const keeper = await projectLabel(eng.id, `keeper-${round}`);
      const wide = await createLabel(workspace, workspace.admin, {
        name: `defect-${round}`,
      });
      const tasks = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          task(eng.id, `Task ${round}-${i}`, i % 2 === 0 ? [wide.id] : []),
        ),
      );
      const answers = await Promise.all([
        ...tasks.map((target) =>
          send(workspace.app, "PATCH", `/api/v1/tasks/${target.id}`, {
            as: workspace.admin,
            body: { labelIds: [doomed.id, keeper.id] },
          }),
        ),
        send(workspace.app, "PATCH", `/api/v1/labels/${wide.id}`, {
          as: workspace.admin,
          body: { name: `bug-${round}`, replaceProjectLabels: true },
        }),
      ]);
      expect(answers.map((sent) => sent.status)).toSatisfy(
        (statuses: number[]) =>
          statuses.every((status) => [200, 422].includes(status)),
      );
      expect(answers.at(-1)?.status).toBe(200);
      const { rows } = await workspace.pool.query(
        "SELECT 1 FROM task_label WHERE label_id = $1",
        [doomed.id],
      );
      expect(rows).toEqual([]);
      for (const [index, target] of tasks.entries()) {
        const { labelIds } = await readTask(
          workspace,
          workspace.admin,
          target.id,
        );
        const accepted = answers[index]?.status === 200;
        expect(labelIds).toEqual(
          accepted ? sorted([keeper.id, wide.id]) : target.labelIds,
        );
      }
    }
  }, 20_000);

  test("renaming a project label onto a workspace label's name stays name-taken even with replaceProjectLabels", async () => {
    const { workspace, eng, projectLabel, createWide, labelIdsOf } =
      await twoProjects();
    const engDefect = await projectLabel(eng.id, "defect");
    const wide = Label.parse((await createWide({ name: "bug" })).body);

    const sent = await send(
      workspace.app,
      "PATCH",
      `/api/v1/labels/${engDefect.id}`,
      {
        as: workspace.admin,
        body: { name: "bug", replaceProjectLabels: true },
      },
    );
    expect(refused(sent, "name-taken").detail).toBeUndefined();
    expect(await labelIdsOf("ENG")).toEqual(sorted([engDefect.id, wide.id]));
  });

  test("a workspace label group taking a project group's name stays name-taken", async () => {
    const { workspace, eng } = await twoProjects();
    await createGroup(workspace, workspace.admin, {
      name: "Size",
      projectId: eng.id,
    });

    const sent = await send(workspace.app, "POST", "/api/v1/label-groups", {
      as: workspace.admin,
      body: { name: "Size", replaceProjectLabels: true },
    });
    expect(refused(sent, "name-taken").detail).toBeUndefined();
    expect(
      await names(workspace, workspace.admin, "/api/v1/label-groups"),
    ).toEqual([]);
  });
});
