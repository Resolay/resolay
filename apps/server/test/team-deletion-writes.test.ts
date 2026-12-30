import { Favorite, Label, ViewPreferences } from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { appFor, type Sent, send } from "./client.ts";
import { createTestPool } from "./database.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addUser,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { link, newTask, patchTask, refused, written } from "./task-fixtures.ts";
import { raceDeletion } from "./team-deletion-race.ts";

async function pair() {
  const workspace = await setUpWorkspace();
  const { admin, app } = workspace;
  const source = await createProject(workspace, admin, "SRC");
  const target = await createProject(workspace, admin, "DST");
  const post = (path: string, body: object) =>
    send(app, "POST", `/api/v1/${path}`, { as: admin, body });
  const race = (teamId: string, write: () => Promise<Sent>) =>
    raceDeletion(workspace, teamId, write, (answer, deleted) => {
      if (deleted) refused(answer, "not-found");
      else expect(answer.status, answer.text).toBeLessThan(300);
    });
  return { workspace, admin, source, target, post, race };
}

test.each(["source", "target"] as const)(
  "moving a task and its child holds the %s team",
  async (side) => {
    const context = await pair();
    const { workspace, admin, source, target, race } = context;
    const parent = await newTask(workspace, admin, {
      teamId: source.id,
      title: "Parent",
    });
    await newTask(workspace, admin, {
      teamId: source.id,
      title: "Child",
      parentId: parent.id,
    });
    await race(context[side].id, () =>
      patchTask(workspace, admin, parent.id, { teamId: target.id }),
    );
    const { rows } = await workspace.pool.query("SELECT project_id FROM task");
    expect(rows).toEqual([
      { project_id: target.id },
      { project_id: target.id },
    ]);
  },
  30000,
);

test("a dependency holds the blocker's team", async () => {
  const { workspace, admin, source, target, race } = await pair();
  const a = await newTask(workspace, admin, {
    teamId: source.id,
    title: "Waiting",
  });
  const b = await newTask(workspace, admin, {
    teamId: target.id,
    title: "First",
  });
  await race(target.id, () => link(workspace, admin, a.id, b.id));
}, 30000);

test("converting labels holds every team whose tasks change", async () => {
  const { workspace, admin, source, target, post } = await pair();
  const body = { name: "Work", color: "#eb5757" };
  for (const team of [source, target]) {
    const label = Label.parse(
      (await post("labels", { ...body, teamId: team.id })).body,
    );
    await newTask(workspace, admin, {
      teamId: team.id,
      title: team.key,
      labelIds: [label.id],
    });
  }
  await raceDeletion(
    workspace,
    target.id,
    () => post("labels", { ...body, replaceProjectLabels: true }),
    (answer, deleted) => {
      if (deleted) refused(answer, "name-taken");
      else expect(answer.status, answer.text).toBe(201);
    },
  );
  expect(
    (await workspace.pool.query("SELECT DISTINCT label_id FROM task_label"))
      .rowCount,
  ).toBe(1);
}, 30000);

test("Project participation and lead changes hold both teams", async () => {
  const { workspace, admin, source, target, race } = await pair();
  const api = outcomes(workspace, admin);
  const { id } = result(
    await api.create({ name: "Launch", leadTeamId: source.id }),
    201,
  );
  await race(target.id, () =>
    api.edit(id, { teamIds: [source.id, target.id] }),
  );
  await race(target.id, () => api.edit(id, { leadTeamId: target.id }));
  await race(source.id, () => api.edit(id, { teamIds: [target.id] }));
}, 30000);

test("moving favorites holds the team of the task beside them", async () => {
  const { workspace, admin, source, target, post, race } = await pair();
  const task = await newTask(workspace, admin, {
    teamId: target.id,
    title: "Work",
  });
  const first = Favorite.parse(
    (await post("favorites", { type: "team", id: source.id })).body,
  );
  const second = Favorite.parse(
    (await post("favorites", { type: "task", id: task.id })).body,
  );
  await race(target.id, () =>
    send(workspace.app, "PATCH", `/api/v1/favorites/${first.id}`, {
      as: admin,
      body: { after: second.id },
    }),
  );
}, 30000);

test("removing personal preferences holds their team", async () => {
  const { workspace, admin, source, post, race } = await pair();
  const { id } = ViewPreferences.parse(
    (
      await post("view-preferences", {
        type: "user",
        viewType: "allTasks",
        team: source.key,
        preferences: { layout: "board" },
      })
    ).body,
  );
  await race(source.id, () =>
    send(workspace.app, "DELETE", `/api/v1/view-preferences/${id}`, {
      as: admin,
    }),
  );
}, 30000);

test("an edit follows a task moved while it waited for the row", async () => {
  const { workspace, admin, source, target } = await pair();
  const task = await newTask(workspace, admin, {
    teamId: source.id,
    title: "Before",
  });
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM task WHERE id = $1 FOR UPDATE", [task.id]);
  const [move, edit] = await runInLockOrder(
    workspace,
    gate,
    () => patchTask(workspace, admin, task.id, { teamId: target.id }),
    () => patchTask(workspace, admin, task.id, { title: "After" }),
  );
  written(move);
  expect(written(edit).task).toMatchObject({
    projectId: target.id,
    title: "After",
    version: 3,
  });
}, 30000);

test("twenty edits reach their task rows together in one private team", async () => {
  const { workspace, admin, source } = await pair();
  const pool = createTestPool(workspace.url, { max: 20 });
  const writers = { ...workspace, pool, app: appFor({ pool }) };
  const tasks = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      newTask(writers, admin, { teamId: source.id, title: `Task ${i}` }),
    ),
  );
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM task WHERE project_id = $1 FOR UPDATE", [
    source.id,
  ]);
  const waiters = tasks.map(({ id }) =>
    patchTask(writers, admin, id, { title: "Edited" }),
  );
  for (const waiter of waiters) settledBeforeTeardown(waiter);
  await untilWaitingOnALock(workspace, {
    waiters,
    blockedBy: gate.pid,
    atLeast: 20,
  });
  await gate.end("COMMIT");
  for (const response of await Promise.all(waiters))
    expect(written(response).task.title).toBe("Edited");
}, 30000);

test.each(["edit", "comment"])(
  "a task %s follows a move even when the original team is then deleted",
  async (operation) => {
    const { workspace, admin, source, target } = await pair();
    const editor = await addUser(workspace, "editor", "admin");
    for (const team of [source, target])
      await setMember(workspace, team.key, editor.id);
    const item = await newTask(workspace, admin, {
      teamId: source.id,
      title: "Original",
    });
    const as = editor.credentials;
    const response = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`SELECT FROM app_user WHERE actor_id = ${editor.id} FOR NO KEY UPDATE`,
        ),
      request: () =>
        operation === "edit"
          ? patchTask(workspace, as, item.id, { title: "Changed" })
          : send(workspace.app, "POST", `/api/v1/tasks/${item.id}/comments`, {
              as,
              body: { body: "Note" },
            }),
      beforeCommit: async (tx) => {
        written(
          await patchTask(workspace, admin, item.id, { teamId: target.id }),
        );
        await tx.execute(
          sql`SELECT FROM project WHERE id = ${source.id} FOR UPDATE`,
        );
        await tx.execute(
          sql`UPDATE project SET deleted_at = now(), deletion_deadline = now() + interval '720 hours' WHERE id = ${source.id}`,
        );
      },
    });
    expect(response.status, response.text).toBe(
      operation === "edit" ? 200 : 201,
    );
  },
  30000,
);
