import { randomUUID } from "node:crypto";
import { TaskListPage } from "@resolay/schema";
import { expect, test } from "vitest";
import { appFor, type Credentials, type Sent, send } from "./client.ts";
import {
  addAgent,
  addUser,
  agentToken,
  changeVisibility,
  createProject,
  joinAsOwner,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  act,
  addStatus,
  newTask,
  refused,
  statusIdOf,
  taskAction,
} from "./task-fixtures.ts";

const path = "/api/v1/workspace-views/preview";
const is = (field: string, ...values: string[]) => ({
  field,
  operator: "is",
  values,
});

function preview(
  w: Workspace,
  as: Credentials = w.admin,
  options: object = {},
) {
  return send(w.app, "POST", path, {
    as,
    body: { timeZone: "UTC", filter: [], ...options },
  });
}

function page(sent: Sent) {
  expect(sent.status, sent.text).toBe(200);
  const { data, nextCursor } = TaskListPage.parse(sent.body);
  return { titles: data.map((t) => t.title), nextCursor };
}

async function label(w: Workspace, teamId?: string) {
  const sent = await send(w.app, "POST", "/api/v1/labels", {
    as: w.admin,
    body: { name: teamId ? "Bug" : "Shared", color: "#eb5757", teamId },
  });
  expect(sent.status, sent.text).toBe(201);
  return (sent.body as { id: string }).id;
}

async function checkConditions(operator: "is" | "isNot") {
  const w = await setUpWorkspace();
  const lead = await addUser(w, "lead");
  const eng = await createProject(w, lead.credentials, "ENG");
  const ops = await createProject(w, lead.credentials, "OPS");
  await joinAsOwner(w, eng.key);
  await joinAsOwner(w, ops.key);
  const project = result(
    await outcomes(w, w.admin).create({
      name: "Release",
      leadTeamId: eng.id,
      teamIds: [ops.id],
    }),
    201,
  );
  const shared = await label(w);
  const bug = await label(w, eng.id);
  const other = await label(w, ops.id);
  const review = await addStatus(w, "ENG", "Review", "started");
  const another = await addStatus(w, "OPS", "Review", "started");
  const common = { priority: 1, outcomeId: project.id, dueOn: "2026-12-26" };
  await newTask(w, w.admin, {
    ...common,
    projectId: eng.id,
    title: "Alpha",
    statusId: review.id,
    labelIds: [bug, shared],
    assigneeId: lead.id,
    pullRequests: [{ url: "https://github.com/example/repo/pull/1" }],
  });
  await newTask(w, w.admin, {
    ...common,
    projectId: ops.id,
    title: "Beta",
    statusId: another.id,
    labelIds: [other, shared],
  });
  await newTask(w, w.admin, {
    projectId: ops.id,
    title: "Gamma",
    statusId: await statusIdOf(w, "OPS", "backlog"),
  });
  await w.pool.query(
    "UPDATE task SET updated_at = CASE WHEN title='Gamma' THEN '2026-11-01'::date ELSE '2026-12-26'::date END",
  );
  w.app = appFor(w, { now: () => new Date("2026-12-26T15:00:00Z") });
  const all = ["Alpha", "Beta", "Gamma"];
  const both = ["Alpha", "Beta"];
  const cases: [ReturnType<typeof is>, string[]][] = [
    [is("team", eng.id), ["Alpha"]],
    [is("team", eng.id, ops.id), all],
    [is("statusType", "started"), both],
    [is("status", review.id), ["Alpha"]],
    [is("assignee", "me"), ["Alpha"]],
    [is("holder", "me"), ["Alpha"]],
    [is("priority", "1"), both],
    [is("label", bug), ["Alpha"]],
    [is("label", shared), both],
    [is("label", bug, other), both],
    [is("label", "none"), ["Gamma"]],
    [is("project", project.id), both],
    [is("project", "none"), ["Gamma"]],
    [is("due", "soon"), both],
    [is("updated", "last7"), both],
    [is("pullRequest", "none"), ["Beta", "Gamma"]],
    [is("text", "Alpha"), ["Alpha"]],
  ];
  const fields = new Set(cases.map(([condition]) => condition.field));
  for (const field of fields) cases.push([is(field), []]);
  for (const [condition, matched] of cases) {
    const filter = [{ ...condition, operator }];
    const shown = page(
      await preview(w, lead.credentials, { filter }),
    ).titles.sort();
    expect(shown, JSON.stringify(filter)).toEqual(
      operator === "is"
        ? matched
        : all.filter((title) => !matched.includes(title)),
    );
  }
  return { w, lead, ops };
}

test("isNot excludes matches across teams with the same status and label names", async () => {
  await checkConditions("isNot");
});

test("is includes matches across teams with the same status and label names", async () => {
  const { w, lead, ops } = await checkConditions("is");
  expect(
    page(
      await preview(w, lead.credentials, {
        filter: [is("team", ops.id), is("statusType", "started")],
      }),
    ).titles,
  ).toEqual(["Beta"]);
  expect(
    page(await preview(w, w.admin, { filter: [is("holder", "me")] })).titles,
  ).toEqual([]);
});

test("a preview matches the reader's active teams and treats unavailable IDs alike", async () => {
  const w = await setUpWorkspace();
  const both = await addUser(w, "both");
  const one = await addUser(w, "one");
  const agent = await addAgent(w, "bot");
  const eng = await createProject(w, both.credentials, "ENG");
  const ops = await createProject(w, both.credentials, "OPS");
  await joinAsOwner(w, eng.key);
  await joinAsOwner(w, ops.key);
  await setMember(w, "ENG", one.id);
  await setMember(w, "ENG", agent.id);
  const key = await personalToken(w, one.credentials, ["read"]);
  const bot = await agentToken(w, agent, ["read"]);
  const project = result(
    await outcomes(w, w.admin).create({
      name: "Launch",
      leadTeamId: ops.id,
      teamIds: [eng.id],
    }),
    201,
  );
  const hidden = result(
    await outcomes(w, w.admin).create({ name: "Draft", leadTeamId: ops.id }),
    201,
  );
  const bug = await label(w, ops.id);
  const status = await statusIdOf(w, "OPS", "started");
  await newTask(w, w.admin, {
    title: "Alpha",
    projectId: eng.id,
    outcomeId: project.id,
  });
  await newTask(w, w.admin, {
    title: "Beta",
    projectId: ops.id,
    statusId: status,
    labelIds: [bug],
    outcomeId: hidden.id,
  });
  const archived = await newTask(w, w.admin, {
    title: "Old",
    projectId: eng.id,
  });
  expect((await taskAction(w, w.admin, archived.id, "archive")).status).toBe(
    200,
  );
  const titles = async (as: Credentials) =>
    page(await preview(w, as)).titles.sort();
  expect(await titles(w.admin)).toEqual(["Alpha", "Beta"]);
  expect(await titles(both.credentials)).toEqual(["Alpha", "Beta"]);
  expect(await titles(one.credentials)).toEqual(["Alpha"]);
  expect(
    page(
      await preview(w, one.credentials, {
        filter: [is("project", project.id)],
      }),
    ).titles,
  ).toEqual(["Alpha"]);
  refused(
    await preview(w, await personalToken(w, one.credentials, ["tasks:write"])),
    "forbidden",
  );
  const check = async (as: Credentials) => {
    for (const [field, id] of [
      ["team", ops.id],
      ["label", bug],
      ["status", status],
      ["project", hidden.id],
    ] as const) {
      for (const operator of ["is", "isNot"]) {
        const read = (value: string) =>
          preview(w, as, { filter: [{ ...is(field, value), operator }] });
        const sent = await read(id);
        expect(page(sent)).toEqual({
          titles: operator === "is" ? [] : ["Alpha"],
          nextCursor: null,
        });
        expect(sent.text).toEqual((await read(randomUUID())).text);
      }
    }
  };
  await check(one.credentials);
  await changeVisibility(w, w.admin, "OPS", "public");
  expect(await titles(one.credentials)).toEqual(["Alpha", "Beta"]);
  expect(await titles(bot)).toEqual(["Alpha"]);
  expect(await titles(key)).toEqual(["Alpha"]);
  await w.pool.query(
    "UPDATE project SET deleted_at=now(), deletion_deadline=now()+interval '720 hours' WHERE id=$1",
    [ops.id],
  );
  await check(w.admin);
});

test("priority ties page by ID and a reader who leaves a team loses its remaining tasks", async () => {
  const w = await setUpWorkspace();
  const reader = await addUser(w, "reader");
  const eng = await createProject(w, w.admin, "ENG");
  const ops = await createProject(w, w.admin, "OPS");
  for (const team of [eng, ops]) await setMember(w, team.key, reader.id);
  for (const [team, title] of [
    [eng, "First"],
    [ops, "Second"],
    [eng, "Third"],
  ] as const) {
    await newTask(w, w.admin, {
      title,
      projectId: team.id,
      priority: 2,
      statusId: await statusIdOf(w, team.key, "started"),
    });
  }
  const options = {
    limit: 1,
    sort: "priority",
    statusType: "started",
    filter: [],
  };
  const read = async (extra: object = {}) =>
    preview(w, reader.credentials, { ...options, ...extra });
  const first = page(await read());
  expect(first.titles).toEqual(["First"]);
  const cursor = first.nextCursor;
  expect(cursor).toBeTypeOf("string");
  const second = page(await read({ cursor }));
  expect(second.titles).toEqual(["Second"]);
  expect(page(await read({ cursor: second.nextCursor }))).toEqual({
    titles: ["Third"],
    nextCursor: null,
  });
  for (const change of [
    { timeZone: "Asia/Tokyo" },
    { filter: [is("priority", "2")] },
    { sort: "-priority" },
    { statusType: "completed" },
  ]) {
    expect(
      refused(await read({ cursor, ...change }), "validation"),
    ).toMatchObject({ errors: [{ in: "body", pointer: "/cursor" }] });
  }
  refused(await preview(w, w.admin, { ...options, cursor }), "validation");
  refused(await read({ sort: "manual" }), "validation");
  refused(
    await read({ filter: [is("unknown", "value")] }),
    "view-filter-unsupported",
  );
  await act(w, w.admin, "DELETE", `/api/v1/teams/OPS/members/${reader.id}`);
  expect(page(await read({ cursor }))).toEqual({
    titles: ["Third"],
    nextCursor: null,
  });
});

test("due and updated use the preview day and restart paging at local midnight", async () => {
  const w = await setUpWorkspace();
  const eng = await createProject(w, w.admin, "ENG");
  for (const title of ["One", "Two"])
    await newTask(w, w.admin, {
      title,
      projectId: eng.id,
      dueOn: "2026-12-26",
    });
  await w.pool.query("UPDATE task SET updated_at='2026-12-19T01:00Z'");
  for (const condition of [is("due", "soon"), is("updated", "last7")]) {
    const read = (now: string, cursor?: string | null) =>
      preview({ ...w, app: appFor(w, { now: () => new Date(now) }) }, w.admin, {
        timeZone: "Asia/Tokyo",
        limit: 1,
        filter: [condition],
        cursor,
      });
    const { nextCursor } = page(await read("2026-12-26T14:59:59Z"));
    expect(nextCursor).toBeTypeOf("string");
    const midnight = "2026-12-26T15:00:00Z";
    refused(await read(midnight, nextCursor), "validation");
    expect(page(await read(midnight)).titles).toEqual([]);
  }
});
