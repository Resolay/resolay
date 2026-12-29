import { randomUUID } from "node:crypto";
import {
  SavedView,
  StatusType,
  TaskListPage,
  TaskListQuery,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import {
  cases,
  caseTasks,
  instant,
  labelNames,
  type Name,
  named,
  people,
} from "../../../packages/schema/test/view-filter-cases.ts";
import { appFor, type Credentials, type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { storeGitHubApp } from "./github-fixtures.ts";
import {
  act,
  addStatus,
  newTask,
  person,
  refused,
  statusIdOf,
} from "./task-fixtures.ts";

function shown(sent: Sent) {
  expect(sent.status, sent.text).toBe(200);
  const { data, ...page } = TaskListPage.parse(sent.body);
  return { ...page, titles: data.map(({ title }) => title) };
}

async function world() {
  const workspace = await setUpWorkspace();
  const mia = await person(workspace, "mia");
  const eng = await createProject(workspace, workspace.admin, "ENG");
  await setMember(workspace, "ENG", mia.id);
  const as = await personalToken(workspace, mia.credentials, [
    "read",
    "tasks:write",
  ]);
  const clock = { now: instant };
  const app = appFor(workspace, { now: () => new Date(clock.now) });
  const post = async (path: string, body: object, by: Credentials = as) => {
    const sent = await send(app, "POST", `/api/v1/${path}`, { as: by, body });
    expect(sent.status, sent.text).toBe(201);
    return sent.body as { id: string };
  };
  return {
    workspace,
    clock,
    mia,
    eng,
    post,
    view: async (body: object = {}) =>
      SavedView.parse(
        await post("views", { teamId: eng.id, name: "Work", ...body }),
      ),
    edit: async (id: string, body: object) =>
      act({ ...workspace, app }, as, "PATCH", `/api/v1/views/${id}`, body),
    get: (id: string) => send(app, "GET", `/api/v1/views/${id}`, { as }),
    task: (body: object) =>
      newTask(workspace, workspace.admin, { projectId: eng.id, ...body }),
    list: (query: Record<string, string>) =>
      send(app, "GET", `/api/v1/tasks?${new URLSearchParams(query)}`, { as }),
  };
}

test("the server shows the tasks of each case of the table shared with the web app", async () => {
  const { workspace, mia, eng, post, view, task, list } = await world();
  await addStatus(workspace, "ENG", "Triage", "triage");
  const gone = await addStatus(workspace, "ENG", "Gone", "started");
  const ids: Partial<Record<Name, string>> = { "gone status": gone.id };
  for (const type of StatusType.options)
    ids[type] = await statusIdOf(workspace, "ENG", type);
  for (const name of labelNames) {
    const body = { name, color: "#eb5757", teamId: eng.id };
    ids[name] = (await post("labels", body, workspace.admin)).id;
  }
  for (const name of people) {
    const { id } = name === "reader" ? mia : await person(workspace, name);
    await setMember(workspace, "ENG", id);
    ids[name] = id;
  }
  await storeGitHubApp(workspace, "unused");
  await workspace.pool.query("UPDATE github_app SET listed_at = now()");
  await workspace.pool.query(
    "INSERT INTO github_repository (github_id, owner, name, private) VALUES (1, 'acme', 'web', false)",
  );
  const linkIn = (at: (typeof caseTasks)[number]) =>
    `https://github.com/acme/${at.pullRequest === "unknown" ? "other" : "web"}/pull/${caseTasks.indexOf(at) + 1}`;
  for (const at of caseTasks) {
    const created = await task({
      title: at.title,
      priority: at.priority,
      statusId: ids[at.statusType],
      labelIds: at.labels?.map((name) => ids[name]) ?? [],
      ...(at.assignee && { assigneeId: ids[at.assignee] }),
      ...(at.delegate && { delegateId: ids[at.delegate] }),
      ...(at.dueOn && { dueOn: at.dueOn }),
      ...(at.pullRequest && { pullRequests: [{ url: linkIn(at) }] }),
    });
    await workspace.pool.query(
      "UPDATE task SET updated_at = $1 WHERE id = $2",
      [at.updatedAt ?? instant, created.id],
    );
  }
  for (const [index, { pullRequest }] of caseTasks.entries())
    await workspace.pool.query(
      "UPDATE pull_request SET state = $2, draft = $3 WHERE number = $1 AND name = 'web'",
      [
        index + 1,
        pullRequest === "draft" ? "open" : pullRequest,
        pullRequest === "draft",
      ],
    );
  const views: string[] = [];
  for (const { shows, filter, ...body } of cases)
    views.push((await view({ ...body, filter: named(filter, ids) })).id);
  await act(
    workspace,
    workspace.admin,
    "DELETE",
    `/api/v1/labels/${ids["gone label"]}`,
  );
  await act(
    workspace,
    workspace.admin,
    "DELETE",
    `/api/v1/statuses/${ids["gone status"]}?moveTo=${ids.started}`,
  );
  await workspace.pool.query(
    "UPDATE actor SET deactivated_at = now() WHERE id = $1",
    [ids.leaver],
  );
  const observed = [];
  for (const id of views)
    observed.push(shown(await list({ view: id })).titles.sort());
  expect(observed.map((shows, at) => ({ ...cases[at], shows }))).toEqual(
    cases.map((at) => ({ ...at, shows: at.shows.toSorted() })),
  );
}, 60_000);

test("an Updated view pages through equal update times in both directions until its day changes", async () => {
  const { workspace, clock, eng, task, view, list } = await world();
  const sameTime = [];
  for (const title of ["One", "Two", "Three"])
    sameTime.push(await task({ title }));
  const ascending = sameTime
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map(({ title }) => title);
  await workspace.pool.query(
    "UPDATE task SET updated_at = $1 WHERE project_id = $2",
    ["2026-09-01T12:00:00.123456Z", eng.id],
  );
  const recent = await task({ title: "Recent" });
  await workspace.pool.query("UPDATE task SET updated_at = $1 WHERE id = $2", [
    instant,
    recent.id,
  ]);
  const { id } = await view({
    timeZone: "Asia/Tokyo",
    display: { viewOrdering: "dateUpdated", orderReversed: true },
    filter: [{ field: "updated", operator: "is", values: ["older60"] }],
  });
  clock.now = "2026-12-26T14:59:59.000Z";
  for (const sort of ["updatedAt", "-updatedAt"]) {
    const query = { view: id, sort, limit: "2" };
    const first = shown(await list(query));
    expect(first.nextCursor).toBeTruthy();
    const next = shown(
      await list({ ...query, cursor: first.nextCursor as string }),
    );
    expect(next.nextCursor).toBeNull();
    expect([...first.titles, ...next.titles]).toEqual(
      sort === "updatedAt" ? ascending : ascending.toReversed(),
    );
  }
  const query = { view: id, sort: "updatedAt", limit: "2" };
  const { nextCursor } = shown(await list(query));
  clock.now = "2026-12-26T15:00:00.000Z";
  expect(
    refused(
      await list({ ...query, cursor: nextCursor as string }),
      "validation",
    ),
  ).toMatchObject({ errors: [{ in: "query", pointer: "/cursor" }] });
}, 30_000);

test("a cursor continues only the list, the view and the version of the view that it came from", async () => {
  const { task, view, edit, list } = await world();
  for (const title of ["One", "Two", "Three"]) await task({ title });
  const { id } = await view();
  const other = await view();
  const first = shown(await list({ view: id, limit: "2" }));
  expect(first).toMatchObject({
    titles: ["Three", "Two"],
    view: { id, version: 1 },
  });
  const cursor = first.nextCursor as string;
  expect(shown(await list({ view: id, limit: "2", cursor }))).toEqual({
    titles: ["One"],
    view: { id, version: 1 },
    nextCursor: null,
  });
  const plain = shown(await list({ limit: "2" }));
  expect(plain).not.toHaveProperty("view");
  const plainCursor = plain.nextCursor as string;
  const decoded = JSON.parse(Buffer.from(plainCursor, "base64url").toString());
  expect(Object.keys(decoded)).toEqual(["sort", "key", "id"]);
  expect(shown(await list({ cursor: plainCursor })).titles).toEqual(["One"]);
  expect(other.version).toBe(1);
  for (const query of [
    { cursor },
    { cursor, view: other.id },
    { cursor: plainCursor, view: id },
  ])
    expect(refused(await list(query), "validation")).toMatchObject({
      errors: [{ in: "query", pointer: "/cursor" }],
    });
  await edit(id, {
    filter: [{ field: "assignee", operator: "is", values: ["none"] }],
  });
  refused(await list({ view: id, cursor }), "validation");
  expect(shown(await list({ view: id })).view).toEqual({ id, version: 2 });
}, 30_000);

test("a cursor of a view with a due date ends with the day of the view, and other cursors go on", async () => {
  const { clock, task, view, list } = await world();
  for (const dueOn of ["2026-12-26", "2026-12-27", "2026-12-28"])
    await task({ title: dueOn, dueOn });
  const dated = await view({
    timeZone: "Asia/Tokyo",
    filter: [{ field: "due", operator: "is", values: ["soon"] }],
  });
  const undated = await view({ timeZone: "Asia/Tokyo" });
  const first = async (query: Record<string, string>) => {
    const { nextCursor } = shown(await list({ ...query, limit: "1" }));
    return { ...query, cursor: nextCursor as string };
  };
  clock.now = "2026-12-26T14:59:58.000Z";
  const next = await first({ view: dated.id });
  const others = [await first({ view: undated.id }), await first({})];
  clock.now = "2026-12-26T14:59:59.000Z";
  expect(shown(await list(next)).titles).toEqual(["2026-12-27", "2026-12-26"]);
  clock.now = "2026-12-26T15:00:00.000Z";
  expect(refused(await list(next), "validation")).toMatchObject({
    errors: [{ in: "query", pointer: "/cursor" }],
  });
  expect(shown(await list({ view: dated.id }))).toEqual({
    titles: ["2026-12-28", "2026-12-27"],
    view: { id: dated.id, version: 1 },
    nextCursor: null,
  });
  for (const query of others)
    expect(shown(await list(query)).titles).toEqual([
      "2026-12-27",
      "2026-12-26",
    ]);
}, 30_000);

test("a page names the version whose filter it used while the view changes", async () => {
  const { workspace, task, view, edit, list } = await world();
  await task({ title: "Urgent", priority: 1 });
  await task({ title: "Low", priority: 4 });
  const only = (value: string) => ({
    filter: [{ field: "priority", operator: "is", values: [value] }],
  });
  const { id } = await view(only("1"));
  const during = await requestDuringChange(workspace, {
    lock: (tx) => tx.execute(sql`LOCK TABLE task IN ACCESS EXCLUSIVE MODE`),
    request: () => list({ view: id }),
    beforeCommit: () => edit(id, only("4")),
  });
  expect(shown(during)).toMatchObject({
    titles: ["Urgent"],
    view: { id, version: 1 },
  });
  expect(shown(await list({ view: id }))).toMatchObject({
    titles: ["Low"],
    view: { id, version: 2 },
  });
}, 30_000);

test("other parameters narrow a view, and its order is the default order", async () => {
  const { workspace, mia, task, view, list } = await world();
  await createProject(workspace, workspace.admin, "OPS");
  await setMember(workspace, "OPS", mia.id);
  await task({ title: "Low", priority: 4, assigneeId: mia.id });
  await task({ title: "Urgent", priority: 1 });
  await task({ title: "Medium", priority: 3, assigneeId: mia.id });
  const { id } = await view({
    filter: [{ field: "priority", operator: "isNot", values: ["1"] }],
  });
  expect(TaskListQuery.parse({ view: id }).sort).toBe("-updatedAt");
  const titles = async (query: Record<string, string>) =>
    shown(await list({ view: id, ...query })).titles;
  expect(await titles({})).toEqual(["Medium", "Low"]);
  expect(await titles({ sort: "-priority" })).toEqual(["Low", "Medium"]);
  expect(await titles({ assignee: "me", priority: "4" })).toEqual(["Low"]);
  expect(await titles({ priority: "1" })).toEqual([]);
  expect(await titles({ team: "ENG", q: "med" })).toEqual(["Medium"]);
  expect(await titles({ team: "OPS" })).toEqual([]);
}, 30_000);

test("a condition that the server does not know refuses the whole list", async () => {
  const { workspace, task, view, list } = await world();
  await task({ title: "One" });
  const { id } = await view();
  const known = { field: "priority", operator: "is", values: ["1"] };
  for (const unknown of [
    { ...known, field: "estimate" },
    { ...known, operator: "contains" },
    { ...known, values: ["1", "urgent"] },
    { ...known, exact: true },
    { field: "status", operator: "is", values: [randomUUID(), "open"] },
  ]) {
    await workspace.pool.query("UPDATE saved_view SET filter = $1", [
      JSON.stringify([
        { field: "due", operator: "is", values: ["none"] },
        unknown,
      ]),
    ]);
    refused(await list({ view: id }), "view-filter-unsupported");
  }
}, 30_000);

test("project conditions match participating projects and stop matching when a project leaves the team", async () => {
  const { workspace, eng, view, edit, get, task, list, post } = await world();
  const other = await createProject(workspace, workspace.admin, "OPS");
  const first = await post(
    "outcomes",
    {
      name: "Harbor",
      leadTeamId: other.id,
      teamIds: [eng.id],
    },
    workspace.admin,
  );
  const second = await post(
    "outcomes",
    {
      name: "Estuary",
      leadTeamId: eng.id,
    },
    workspace.admin,
  );
  await task({ title: "Pump", outcomeId: second.id });
  await task({ title: "Buoy" });
  const condition = {
    field: "project",
    operator: "is",
    values: [first.id, second.id],
  };
  const saved = await view({ filter: [condition] });
  const read = async () => shown(await list({ view: saved.id })).titles;
  expect(await read()).toEqual(["Pump"]);
  const exclude = { ...condition, operator: "isNot" };
  await edit(saved.id, { filter: [exclude] });
  expect(await read()).toEqual(["Buoy"]);
  await act(
    workspace,
    workspace.admin,
    "PATCH",
    `/api/v1/outcomes/${first.id}`,
    { teamIds: [other.id] },
  );
  expect(await read()).toEqual([]);
  await edit(saved.id, { filter: [exclude] });
  expect(SavedView.parse((await get(saved.id)).body).missing).toEqual([
    "project",
  ]);
  await edit(saved.id, { filter: [{ ...condition, values: ["none"] }] });
  expect(await read()).toEqual(["Buoy"]);
});
