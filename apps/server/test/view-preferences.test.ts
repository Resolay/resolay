import type { ViewPreferences } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { person, refused } from "./task-fixtures.ts";

const path = "/api/v1/view-preferences";

function create(
  workspace: Workspace,
  as: Credentials,
  body: { [key: string]: unknown },
): Promise<Sent> {
  return send(workspace.app, "POST", path, { as, body });
}

async function created(
  workspace: Workspace,
  as: Credentials,
  body: { [key: string]: unknown },
): Promise<ViewPreferences> {
  const sent = await create(workspace, as, body);
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return sent.body as ViewPreferences;
}

function read(
  workspace: Workspace,
  as: Credentials,
  query: string,
): Promise<Sent> {
  return send(workspace.app, "GET", `${path}?${query}`, { as });
}

async function records(
  workspace: Workspace,
  as: Credentials,
  query: string,
): Promise<ViewPreferences[]> {
  const sent = await read(workspace, as, query);
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return (sent.body as { data: ViewPreferences[] }).data;
}

function patch(
  workspace: Workspace,
  as: Credentials,
  id: string,
  preferences: unknown,
): Promise<Sent> {
  return send(workspace.app, "PATCH", `${path}/${id}`, {
    as,
    body: { preferences },
  });
}

function remove(
  workspace: Workspace,
  as: Credentials,
  id: string,
): Promise<Sent> {
  return send(workspace.app, "DELETE", `${path}/${id}`, { as });
}

async function storedCount(workspace: Workspace): Promise<number> {
  const { rows } = await workspace.pool.query<{ count: string }>(
    "SELECT count(*) FROM view_preferences",
  );
  return Number(rows[0]?.count);
}

async function engWithMember() {
  const workspace = await setUpWorkspace();
  const ada = await person(workspace, "ada");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, workspace.admin, "ENG");
  await setMember(workspace, "ENG", ada.id);
  return { workspace, ada, bob, eng };
}

describe("view preferences", () => {
  test("creating a record answers it, and creating again for the same type, view and scope replaces it, so a retry converges", async () => {
    const { workspace, ada, eng } = await engWithMember();
    const first = await created(workspace, ada.credentials, {
      type: "user",
      viewType: "allTasks",
      project: "ENG",
      preferences: { layout: "board", taskGrouping: "priority" },
    });
    expect(first).toEqual({
      id: expect.any(String),
      type: "user",
      viewType: "allTasks",
      projectId: eng.id,
      teamId: eng.id,
      preferences: { layout: "board", taskGrouping: "priority" },
      createdAt: expect.any(String),
      updatedAt: first.createdAt,
    });

    const second = await created(workspace, ada.credentials, {
      type: "user",
      viewType: "allTasks",
      project: "ENG",
      preferences: { fieldPriority: false },
    });
    expect(second.preferences).toEqual({ fieldPriority: false });
    expect(
      await records(
        workspace,
        ada.credentials,
        "viewType=allTasks&project=ENG",
      ),
    ).toEqual([second]);

    const shared = { type: "workspace", viewType: "myTasks", preferences: {} };
    await created(workspace, ada.credentials, shared);
    const retried = await created(workspace, ada.credentials, shared);
    expect(
      await records(workspace, ada.credentials, "viewType=myTasks"),
    ).toEqual([retried]);
    expect(await storedCount(workspace)).toBe(2);
  });

  test("GET answers the caller's own record and the shared default of that view and scope, and nothing of another view, scope or person", async () => {
    const { workspace, ada, bob } = await engWithMember();
    await createProject(workspace, workspace.admin, "OPS");
    await setMember(workspace, "OPS", ada.id);
    const own = await created(workspace, ada.credentials, {
      type: "user",
      viewType: "allTasks",
      project: "ENG",
      preferences: { layout: "list" },
    });
    const shared = await created(workspace, workspace.admin, {
      type: "workspace",
      viewType: "allTasks",
      project: "ENG",
      preferences: { layout: "board" },
    });
    await created(workspace, workspace.admin, {
      type: "user",
      viewType: "allTasks",
      project: "ENG",
      preferences: { fieldAssignee: false },
    });
    await created(workspace, ada.credentials, {
      type: "user",
      viewType: "allTasks",
      project: "OPS",
      preferences: { layout: "board" },
    });
    await created(workspace, bob.credentials, {
      type: "user",
      viewType: "myTasks",
      preferences: { taskGrouping: "priority" },
    });

    const answered = await records(
      workspace,
      ada.credentials,
      "viewType=allTasks&project=ENG",
    );
    expect(answered).toHaveLength(2);
    expect(answered).toEqual(expect.arrayContaining([own, shared]));
    expect(
      await records(workspace, ada.credentials, "viewType=myTasks"),
    ).toEqual([]);
  });

  test("PATCH replaces the preferences whole, and {} empties them", async () => {
    const { workspace, ada } = await engWithMember();
    const record = await created(workspace, ada.credentials, {
      type: "user",
      viewType: "myTasks",
      preferences: { taskGrouping: "priority", fieldAssignee: false },
    });

    const replaced = await patch(workspace, ada.credentials, record.id, {
      fieldPriority: false,
    });
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(200);
    expect(replaced.body).toEqual({
      ...record,
      preferences: { fieldPriority: false },
      updatedAt: expect.any(String),
    });
    expect(
      Date.parse((replaced.body as ViewPreferences).updatedAt),
    ).toBeGreaterThanOrEqual(Date.parse(record.updatedAt));

    const emptied = await patch(workspace, ada.credentials, record.id, {});
    expect(emptied.status).toBe(200);
    expect((emptied.body as ViewPreferences).preferences).toEqual({});
    expect(
      await records(workspace, ada.credentials, "viewType=myTasks"),
    ).toEqual([emptied.body]);
  });

  test("a person deletes their own record, deleting it again answers 204, and another person's record answers 404 and stays", async () => {
    const { workspace, ada, bob } = await engWithMember();
    const record = await created(workspace, ada.credentials, {
      type: "user",
      viewType: "myTasksActivity",
      preferences: { taskGrouping: "activityDate" },
    });

    refused(await remove(workspace, bob.credentials, record.id), "not-found");
    refused(
      await patch(workspace, bob.credentials, record.id, {}),
      "not-found",
    );
    expect(
      await records(workspace, bob.credentials, "viewType=myTasksActivity"),
    ).toEqual([]);
    expect(
      await records(workspace, ada.credentials, "viewType=myTasksActivity"),
    ).toEqual([record]);

    expect((await remove(workspace, ada.credentials, record.id)).status).toBe(
      204,
    );
    expect((await remove(workspace, ada.credentials, record.id)).status).toBe(
      204,
    );
    expect(
      await records(workspace, ada.credentials, "viewType=myTasksActivity"),
    ).toEqual([]);
  });

  test("a shared default is not deleted, only emptied with PATCH {}", async () => {
    const { workspace, ada } = await engWithMember();
    const shared = await created(workspace, workspace.admin, {
      type: "workspace",
      viewType: "myTasksSubscribedTo",
      preferences: { showCompletedTasks: "all" },
    });

    refused(await remove(workspace, ada.credentials, shared.id), "forbidden");
    refused(await remove(workspace, workspace.admin, shared.id), "forbidden");
    expect(
      await records(workspace, ada.credentials, "viewType=myTasksSubscribedTo"),
    ).toEqual([shared]);
  });

  test("anyone who can see the view writes its shared default: any member of the project for a project's task view, and every person for a My tasks view", async () => {
    const { workspace, ada, bob } = await engWithMember();
    const byAdmin = await created(workspace, workspace.admin, {
      type: "workspace",
      viewType: "allTasks",
      project: "ENG",
      preferences: { layout: "board" },
    });

    const patched = await patch(workspace, ada.credentials, byAdmin.id, {
      layout: "list",
      taskGrouping: "none",
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const byMember = await created(workspace, ada.credentials, {
      type: "workspace",
      viewType: "allTasks",
      project: "ENG",
      preferences: { viewOrdering: "dateUpdated" },
    });
    expect(
      await records(
        workspace,
        workspace.admin,
        "viewType=allTasks&project=ENG",
      ),
    ).toEqual([byMember]);

    const byBob = await created(workspace, bob.credentials, {
      type: "workspace",
      viewType: "myTasksCreatedByMe",
      preferences: { taskGrouping: "none", viewOrdering: "dateCreated" },
    });
    expect(
      await records(workspace, ada.credentials, "viewType=myTasksCreatedByMe"),
    ).toEqual([byBob]);
    const byAda = await patch(workspace, ada.credentials, byBob.id, {
      showCompletedTasks: "all",
    });
    expect(byAda.status).toBe(200);
  });

  test("a project the caller cannot see answers 404 on every route, as an unknown project does", async () => {
    const { workspace, ada, bob } = await engWithMember();
    const shared = await created(workspace, ada.credentials, {
      type: "workspace",
      viewType: "allTasks",
      project: "ENG",
      preferences: { layout: "board" },
    });

    refused(
      await read(workspace, bob.credentials, "viewType=allTasks&project=ENG"),
      "not-found",
    );
    refused(
      await read(workspace, bob.credentials, "viewType=allTasks&project=NOPE"),
      "not-found",
    );
    for (const type of ["user", "workspace"]) {
      refused(
        await create(workspace, bob.credentials, {
          type,
          viewType: "allTasks",
          project: "ENG",
          preferences: {},
        }),
        "not-found",
      );
    }
    refused(
      await patch(workspace, bob.credentials, shared.id, {}),
      "not-found",
    );
    refused(await remove(workspace, bob.credentials, shared.id), "not-found");
    expect(
      await records(
        workspace,
        ada.credentials,
        "viewType=allTasks&project=ENG",
      ),
    ).toEqual([shared]);
  });

  test("a person who leaves the project no longer reads or writes its records, and can still delete their own", async () => {
    const { workspace, ada } = await engWithMember();
    const own = await created(workspace, ada.credentials, {
      type: "user",
      viewType: "allTasks",
      project: "ENG",
      preferences: { layout: "board" },
    });
    const removed = await send(
      workspace.app,
      "DELETE",
      `/api/v1/projects/ENG/members/${ada.id}`,
      { as: workspace.admin },
    );
    expect(removed.status).toBe(204);

    refused(
      await read(workspace, ada.credentials, "viewType=allTasks&project=ENG"),
      "not-found",
    );
    refused(await patch(workspace, ada.credentials, own.id, {}), "not-found");
    expect((await remove(workspace, ada.credentials, own.id)).status).toBe(204);
    expect(await storedCount(workspace)).toBe(0);
  });

  test("an agent answers 403 humans-only on every route", async () => {
    const { workspace, ada } = await engWithMember();
    const record = await created(workspace, ada.credentials, {
      type: "workspace",
      viewType: "myTasks",
      preferences: {},
    });
    const builder = await addAgent(workspace, "builder");
    await setMember(workspace, "ENG", builder.id);
    const agent = await agentToken(workspace, builder);

    refused(await read(workspace, agent, "viewType=myTasks"), "humans-only");
    refused(
      await read(workspace, agent, "viewType=allTasks&project=ENG"),
      "humans-only",
    );
    refused(
      await create(workspace, agent, {
        type: "workspace",
        viewType: "myTasks",
        preferences: {},
      }),
      "humans-only",
    );
    refused(await patch(workspace, agent, record.id, {}), "humans-only");
    refused(await remove(workspace, agent, record.id), "humans-only");
  });

  test("a token with only the read scope reads but cannot write", async () => {
    const { workspace, ada } = await engWithMember();
    const record = await created(workspace, ada.credentials, {
      type: "user",
      viewType: "myTasks",
      preferences: { fieldPriority: false },
    });
    const reader = await personalToken(workspace, ada.credentials, ["read"]);

    expect(await records(workspace, reader, "viewType=myTasks")).toEqual([
      record,
    ]);
    refused(
      await create(workspace, reader, {
        type: "user",
        viewType: "myTasks",
        preferences: {},
      }),
      "forbidden",
    );
    refused(await patch(workspace, reader, record.id, {}), "forbidden");
    refused(await remove(workspace, reader, record.id), "forbidden");
    expect(
      await records(workspace, ada.credentials, "viewType=myTasks"),
    ).toEqual([record]);
  });

  test.each([
    ["an unknown key", "myTasks", { density: "compact" }],
    ["an unknown value", "allTasks", { layout: "split" }],
    ["a value of the wrong kind", "allTasks", { fieldPriority: "yes" }],
    [
      "a layout on a My tasks view, which has the list only",
      "myTasks",
      { layout: "list" },
    ],
    [
      "status type grouping on a project's task view",
      "allTasks",
      { taskGrouping: "statusType" },
    ],
    [
      "status grouping on a My tasks view",
      "myTasksSubscribedTo",
      { taskGrouping: "status" },
    ],
    [
      "activity date grouping outside the Activity tab",
      "myTasksCreatedByMe",
      { taskGrouping: "activityDate" },
    ],
    [
      "ordering by my activity outside the Activity tab",
      "allTasks",
      { viewOrdering: "dateMyActivity" },
    ],
    [
      "completed task visibility on a project's task view",
      "allTasks",
      { showCompletedTasks: "none" },
    ],
    [
      "empty group visibility on a My tasks view",
      "myTasks",
      { showEmptyGroupsList: true },
    ],
  ])(
    "%s answers 400 validation on create and on PATCH",
    async (_rule, viewType, preferences) => {
      const { workspace, ada } = await engWithMember();
      const scope = viewType === "allTasks" ? { project: "ENG" } : {};
      const record = await created(workspace, ada.credentials, {
        type: "user",
        viewType,
        ...scope,
        preferences: {},
      });

      refused(
        await create(workspace, ada.credentials, {
          type: "user",
          viewType,
          ...scope,
          preferences,
        }),
        "validation",
      );
      refused(
        await patch(workspace, ada.credentials, record.id, preferences),
        "validation",
      );
      expect(
        await records(
          workspace,
          ada.credentials,
          `viewType=${viewType}${viewType === "allTasks" ? "&project=ENG" : ""}`,
        ),
      ).toEqual([record]);
    },
  );

  test.each([
    [
      "an unknown view type",
      { type: "user", viewType: "board", preferences: {} },
    ],
    [
      "an unknown record type",
      { type: "organization", viewType: "myTasks", preferences: {} },
    ],
    [
      "a project's task view without a project",
      { type: "user", viewType: "allTasks", preferences: {} },
    ],
    [
      "a My tasks view with a project",
      { type: "user", viewType: "myTasks", project: "ENG", preferences: {} },
    ],
    [
      "preferences that are not an object",
      { type: "user", viewType: "myTasks", preferences: [] },
    ],
  ])("%s answers 400 validation on create", async (_rule, body) => {
    const { workspace, ada } = await engWithMember();
    refused(await create(workspace, ada.credentials, body), "validation");
    expect(await storedCount(workspace)).toBe(0);
  });

  test.each([
    ["no view type", ""],
    ["an unknown view type", "viewType=board"],
    ["a project's task view without a project", "viewType=allTasks"],
    ["a My tasks view with a project", "viewType=myTasks&project=ENG"],
  ])("GET with %s answers 400 validation", async (_rule, query) => {
    const { workspace, ada } = await engWithMember();
    refused(await read(workspace, ada.credentials, query), "validation");
  });

  test("each view type takes the values only it offers: the Activity tab orders by my activity and groups by activity date, and a project's task view takes a layout", async () => {
    const { workspace, ada } = await engWithMember();
    const activity = {
      taskGrouping: "activityDate",
      viewOrdering: "dateMyActivity",
      viewOrderingDirection: "desc",
      showCompletedTasks: "all",
      fieldPriority: true,
      fieldAssignee: false,
    };
    expect(
      (
        await created(workspace, ada.credentials, {
          type: "user",
          viewType: "myTasksActivity",
          preferences: activity,
        })
      ).preferences,
    ).toEqual(activity);
    const project = {
      layout: "board",
      taskGrouping: "none",
      viewOrdering: "dateCreated",
      viewOrderingDirection: "asc",
      fieldPriority: false,
      fieldAssignee: true,
    };
    expect(
      (
        await created(workspace, ada.credentials, {
          type: "user",
          viewType: "allTasks",
          project: "ENG",
          preferences: project,
        })
      ).preferences,
    ).toEqual(project);
  });

  test("a project's task view stores whether empty groups show for the list and for the board, the time options and the timeline, on create and on PATCH, and leaves out what was not sent", async () => {
    const { workspace, ada } = await engWithMember();
    const record = await created(workspace, ada.credentials, {
      type: "user",
      viewType: "allTasks",
      project: "ENG",
      preferences: { showEmptyGroupsList: true },
    });
    const stored = async () =>
      (
        await records(
          workspace,
          ada.credentials,
          "viewType=allTasks&project=ENG",
        )
      ).map(({ preferences }) => preferences);
    expect(await stored()).toEqual([{ showEmptyGroupsList: true }]);

    const both = {
      showEmptyGroupsList: true,
      showEmptyGroupsBoard: false,
      fieldTimeInStatus: false,
      fieldTimeWithHolder: false,
      orderByTimeInStatus: true,
      orderByRecentlyFinished: true,
      layout: "list",
      showTimeline: true,
    };
    const patched = await patch(workspace, ada.credentials, record.id, both);
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(await stored()).toEqual([both]);
  });

  test("the views of all, active and backlog tasks of a project each keep their own settings and their own shared default", async () => {
    const { workspace, ada, eng } = await engWithMember();
    const settings = {
      allTasks: { layout: "list", showEmptyGroupsList: true },
      activeTasks: { layout: "board", taskGrouping: "priority" },
      backlog: { viewOrdering: "dateCreated", fieldAssignee: false },
    };
    const views = Object.keys(settings) as (keyof typeof settings)[];
    const saved = new Map<string, ViewPreferences[]>();
    for (const viewType of views) {
      expect(
        await records(
          workspace,
          ada.credentials,
          `viewType=${viewType}&project=ENG`,
        ),
      ).toEqual([]);
      const own = await created(workspace, ada.credentials, {
        type: "user",
        viewType,
        project: "ENG",
        preferences: settings[viewType],
      });
      expect(own).toMatchObject({
        viewType,
        projectId: eng.id,
        preferences: settings[viewType],
      });
      const shared = await created(workspace, ada.credentials, {
        type: "workspace",
        viewType,
        team: "ENG",
        preferences: { fieldPriority: viewType === "backlog" },
      });
      saved.set(viewType, [own, shared]);
    }

    const [active] = saved.get("activeTasks") ?? [];
    const patched = await patch(
      workspace,
      ada.credentials,
      active?.id as string,
      { layout: "list" },
    );
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    saved.get("activeTasks")?.splice(0, 1, patched.body as ViewPreferences);
    for (const viewType of views) {
      expect(
        await records(
          workspace,
          ada.credentials,
          `viewType=${viewType}&project=ENG`,
        ),
      ).toEqual(saved.get(viewType));
    }
  });

  test.each(["activeTasks", "backlog"])(
    "the %s view answers 400 without a project, and 404 for a project the caller cannot see",
    async (viewType) => {
      const { workspace, bob } = await engWithMember();
      const body = { type: "user", viewType, preferences: {} };
      refused(await create(workspace, workspace.admin, body), "validation");
      refused(
        await read(workspace, workspace.admin, `viewType=${viewType}`),
        "validation",
      );
      refused(
        await create(workspace, bob.credentials, { ...body, project: "ENG" }),
        "not-found",
      );
      refused(
        await read(
          workspace,
          bob.credentials,
          `viewType=${viewType}&project=ENG`,
        ),
        "not-found",
      );
      expect(await storedCount(workspace)).toBe(0);
    },
  );

  test("a stored key or value the release no longer accepts is dropped on read, and the stored record is not rewritten", async () => {
    const { workspace, ada } = await engWithMember();
    const record = await created(workspace, ada.credentials, {
      type: "user",
      viewType: "myTasks",
      preferences: {},
    });
    const stored = {
      taskGrouping: "cycle",
      layout: "board",
      density: "compact",
      fieldPriority: false,
      viewOrdering: "dateUpdated",
    };
    await workspace.pool.query(
      "UPDATE view_preferences SET preferences = $1 WHERE id = $2",
      [JSON.stringify(stored), record.id],
    );

    expect(
      await records(workspace, ada.credentials, "viewType=myTasks"),
    ).toEqual([
      {
        ...record,
        preferences: { fieldPriority: false, viewOrdering: "dateUpdated" },
      },
    ]);
    const { rows } = await workspace.pool.query(
      "SELECT preferences, updated_at FROM view_preferences WHERE id = $1",
      [record.id],
    );
    expect(rows).toEqual([
      { preferences: stored, updated_at: new Date(record.updatedAt) },
    ]);
  });

  test("outcomeTasks stores personal and shared project task preferences without a team", async () => {
    const { workspace, ada, bob } = await engWithMember();
    const own = await created(workspace, ada.credentials, {
      type: "user",
      viewType: "outcomeTasks",
      preferences: {
        layout: "board",
        taskGrouping: "assignee",
        showCompletedTasks: "none",
      },
    });
    expect(own).toEqual({
      id: expect.any(String),
      type: "user",
      viewType: "outcomeTasks",
      projectId: null,
      teamId: null,
      preferences: {
        layout: "board",
        taskGrouping: "assignee",
        showCompletedTasks: "none",
      },
      createdAt: expect.any(String),
      updatedAt: own.createdAt,
    });
    const shared = await created(workspace, bob.credentials, {
      type: "workspace",
      viewType: "outcomeTasks",
      preferences: { taskGrouping: "priority" },
    });
    expect(
      await records(workspace, ada.credentials, "viewType=outcomeTasks"),
    ).toEqual([own, shared]);
    expect(
      await records(workspace, bob.credentials, "viewType=outcomeTasks"),
    ).toEqual([shared]);

    const patched = await patch(workspace, ada.credentials, own.id, {
      layout: "list",
      taskGrouping: "statusType",
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect((patched.body as ViewPreferences).preferences).toEqual({
      layout: "list",
      taskGrouping: "statusType",
    });

    refused(
      await create(workspace, ada.credentials, {
        type: "user",
        viewType: "outcomeTasks",
        project: "ENG",
        preferences: {},
      }),
      "validation",
    );
    refused(
      await read(
        workspace,
        ada.credentials,
        "viewType=outcomeTasks&project=ENG",
      ),
      "validation",
    );
    for (const invalid of [
      { taskGrouping: "status" },
      { orderManually: true },
      { showTimeline: true },
    ]) {
      refused(
        await create(workspace, ada.credentials, {
          type: "user",
          viewType: "outcomeTasks",
          preferences: invalid,
        }),
        "validation",
      );
    }
  });
});
