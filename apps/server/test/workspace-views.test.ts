import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import {
  Favorite,
  openApiDocument,
  SavedView,
  TaskListPage,
  WorkspaceView,
} from "@resolay/schema";
import { expect, test } from "vitest";
import { sha256 } from "../src/auth/secrets.ts";
import { database } from "../src/db/client.ts";
import { purgeDueTeams } from "../src/db/team-purge.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  addAgent,
  addUser,
  agentToken,
  changeVisibility,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { act, newTask, statusIdOf } from "./task-fixtures.ts";

const path = "/api/v1/workspace-views";
const is = (field: string, ...values: string[]) => ({
  field,
  operator: "is",
  values,
});
function asReader({ app }: Workspace, as: Credentials, mcp = false) {
  const access = { as, ...(mcp && { mcpEndpoint: "/mcp" as const }) };
  return {
    get: (url: string) => send(app, "GET", url, access),
    create: (body: object = {}, key?: string) =>
      send(app, "POST", path, {
        ...access,
        body: { name: "Open", ...body },
        headers: key ? { "Idempotency-Key": key } : {},
      }),
    edit: (id: string, body: object, version = 1) =>
      send(app, "PATCH", `${path}/${id}`, {
        ...access,
        body,
        headers: { "If-Match": `"${version}"` },
      }),
    remove: (id: string) => send(app, "DELETE", `${path}/${id}`, access),
    star: (id: string) =>
      send(app, "POST", "/api/v1/favorites", {
        ...access,
        body: { type: "view", id },
      }),
    tasks: (id: string, more = "") =>
      send(app, "GET", `/api/v1/tasks?view=${id}${more}`, access),
  };
}
function view(sent: Sent, status = 200) {
  expect(sent.status, sent.text).toBe(status);
  expect(sent.body).not.toHaveProperty("teamId");
  const parsed = WorkspaceView.parse(sent.body);
  expect(sent.headers.get("etag")).toBe(`"${parsed.version}"`);
  return parsed;
}

test("workspace access applies to the actor and the authority of this request", async () => {
  const w = await setUpWorkspace();
  const member = await addUser(w, "member");
  const admin = await adminWhoIsNotAnOwner(w, "manager");
  const suspended = await addUser(w, "suspended");
  const removed = await addUser(w, "removed");
  const other = asReader(w, (await addUser(w, "other")).credentials);
  const agent = await addAgent(w, "bot");
  const scopes = ["read", "tasks:write"];
  const key = await personalToken(w, w.admin, scopes);
  const privileged = await personalToken(w, w.admin, [...scopes, "admin"]);
  const lead = await addUser(w, "lead");
  const privateTeam = await createProject(w, lead.credentials, "HID");
  const open = await createProject(w, lead.credentials, "OPEN");
  await changeVisibility(w, lead.credentials, open.key, "public");
  await setMember(w, "HID", removed.id, "member", lead.credentials);
  await act(
    w,
    lead.credentials,
    "DELETE",
    `/api/v1/teams/HID/members/${removed.id}`,
  );
  await act(w, w.admin, "PATCH", `/api/v1/users/${suspended.id}`, {
    deactivated: true,
  });
  const creator = asReader(w, lead.credentials);
  const personal = view(await other.create(), 201);
  const cases: [
    name: string,
    caller: Credentials,
    read: number,
    editShared: number,
    deleteShared: number,
    personalDisplay: number,
    readableTeams: string[],
  ][] = [
    ["member", member.credentials, 200, 200, 403, 200, [open.id]],
    ["admin", admin.credentials, 200, 200, 204, 200, [open.id]],
    ["owner", w.admin, 200, 200, 204, 200, [open.id]],
    ["agent", await agentToken(w, agent, scopes), 200, 403, 403, 403, []],
    ["ordinary key", key, 200, 403, 403, 200, []],
    ["admin key", privileged, 200, 200, 204, 200, [open.id]],
    ["admin key over MCP", privileged, 200, 403, 403, 200, []],
    ["removed from team", removed.credentials, 200, 200, 403, 200, [open.id]],
    ["suspended", suspended.credentials, 401, 401, 401, 401, []],
  ];
  for (const [name, as, read, edit, del, display, teams] of cases) {
    const client = asReader(w, as, name.endsWith("MCP"));
    const shared = view(
      await creator.create({
        shared: true,
        filter: [is("team", privateTeam.id, open.id)],
      }),
      201,
    );
    const target = view(await other.create({ shared: true }), 201);
    const check = async (request: Promise<Sent>, expected: number) => {
      const sent = await request;
      expect(sent.status, `${name} ${sent.text}`).toBe(expected);
      return sent;
    };
    const otherPersonal = read === 401 ? 401 : 404;
    await check(client.get(path), read);
    await check(client.get(`${path}/${personal.id}`), otherPersonal);
    await check(client.edit(personal.id, { name: "Changed" }), otherPersonal);
    await check(client.remove(personal.id), otherPersonal);
    const found = await check(client.get(`${path}/${shared.id}`), read);
    if (read === 200)
      expect(view(found).filter, name).toEqual([is("team", ...teams)]);
    await check(client.tasks(shared.id), read);
    await check(
      client.edit(target.id, { shared: false }),
      read === 401 ? 401 : 403,
    );
    const choices = await check(
      client.edit(target.id, { personalDisplay: { layout: "list" } }),
      display,
    );
    if (display === 200)
      expect(view(choices).personalDisplay).toEqual({ layout: "list" });
    await check(client.star(target.id), display === 200 ? 201 : display);
    await check(
      client.edit(target.id, {
        name: "Renamed",
        filter: [is("priority", "1")],
      }),
      edit,
    );
    await check(client.remove(target.id), del);
    await check(client.create({ shared: true }), edit === 200 ? 201 : edit);
    const created = await check(client.create(), read === 401 ? 401 : 201);
    if (read === 401) continue;
    const own = view(created, 201);
    await check(client.get(`${path}/${own.id}`), 200);
    await check(client.edit(own.id, { name: "My view" }), 200);
    await check(client.edit(own.id, { shared: true }, 2), edit);
    if (edit === 200) {
      await check(client.edit(own.id, { shared: false }, 3), 200);
      await check(client.edit(own.id, { shared: true }, 4), 200);
    }
    await check(client.remove(own.id), 204);
    if (as === key || name.endsWith("MCP")) {
      await check(client.edit(shared.id, { shared: false }), 403);
      await check(client.remove(shared.id), 403);
    }
  }
}, 30_000);

const order = {
  viewOrdering: "dateCreated",
  orderByTimeInStatus: false,
  orderByRecentlyFinished: false,
  orderReversed: false,
};

test("one save changes a view and the saver's own choices together or not at all", async () => {
  const w = await setUpWorkspace();
  const owner = asReader(w, w.admin);
  const reader = asReader(w, (await addUser(w, "reader")).credentials);
  const { id, display } = view(await owner.create({ shared: true }), 201);
  const read = async () => view(await owner.get(`${path}/${id}`));
  const choose = async (personalDisplay: object, version = 1) =>
    view(await owner.edit(id, { personalDisplay }, version));
  await choose({ ...order, orderReversed: true, taskGrouping: "team" });
  view(await reader.edit(id, { personalDisplay: order }));
  const before = await choose({ taskGrouping: "priority" });
  const body = {
    filter: [is("priority", "1")],
    display: { ...display, ...order },
    personalDisplay: order,
    saveTogether: true,
  };

  const unknown = [is("label", randomUUID())];
  expect((await owner.edit(id, { ...body, filter: unknown })).status).toBe(400);
  expect(await read()).toEqual(before);
  await w.pool.query(`
    CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'refused'; END $$;
    CREATE TRIGGER refuse_write BEFORE UPDATE ON saved_view
      FOR EACH ROW EXECUTE FUNCTION refuse_write()`);
  expect((await owner.edit(id, body)).status).toBe(500);
  expect(await read()).toEqual(before);
  await w.pool.query("DROP TRIGGER refuse_write ON saved_view");

  const saved = view(await owner.edit(id, body));
  expect(saved).toMatchObject({ filter: body.filter, version: 2 });
  expect(saved.display).toMatchObject(order);
  expect(saved.personalDisplay).toEqual({ taskGrouping: "priority" });
  expect((await owner.edit(id, body)).status).toBe(412);
  expect(await read()).toEqual(saved);
  const others = view(await reader.get(`${path}/${id}`)).personalDisplay;
  expect(others).toEqual(order);

  const personalDisplay = { taskGrouping: "statusType" };
  const removal = {
    removeFields: ["priority"],
    personalDisplay,
    saveTogether: true,
  };
  expect(view(await owner.edit(id, removal, 2))).toMatchObject({
    filter: [],
    personalDisplay: {},
    version: 3,
  });
});

const byProject = { taskGrouping: "none", groupByProject: true };
const noGrouping = { taskGrouping: "none", groupByProject: false };

test("a grouping by project and every other grouping replace each other as one choice", async () => {
  const w = await setUpWorkspace();
  const owner = asReader(w, w.admin);
  const reader = asReader(w, (await addUser(w, "reader")).credentials);
  const agent = asReader(w, await agentToken(w, await addAgent(w, "bot")));
  const made = view(
    await owner.create({ display: byProject, shared: true }),
    201,
  );
  const { id } = made;
  const at = `${path}/${id}`;
  const own = { ...order, fieldPriority: false };
  const choose = async (personalDisplay: object, version = 1) =>
    view(await owner.edit(id, { personalDisplay }, version)).personalDisplay;

  expect(made.display).toMatchObject(byProject);
  expect(await choose(own)).toEqual(own);
  expect(await choose(byProject)).toEqual(own);
  const team = { taskGrouping: "team" };
  expect(await choose(team)).toEqual({ ...own, ...team });
  expect(await choose({ taskGrouping: "none" })).toEqual({
    ...own,
    ...noGrouping,
  });
  expect(await choose(byProject)).toEqual(own);
  expect(view(await owner.edit(id, { display: made.display })).version).toBe(1);
  await choose(own);

  const save = async (grouping: object, version: number) =>
    view(
      await owner.edit(
        id,
        {
          display: {
            ...made.display,
            groupByProject: undefined,
            ...grouping,
          },
          personalDisplay: grouping,
          saveTogether: true,
        },
        version,
      ),
    );
  const mine = { ...byProject, orderReversed: true };
  for (const [version, grouping] of [
    team,
    byProject,
    noGrouping,
    byProject,
  ].entries()) {
    const saved = await save(grouping, version + 1);
    expect(saved.version).toBe(version + 2);
    expect(saved.display).toMatchObject(grouping);
    expect(!!saved.display.groupByProject).toBe(grouping === byProject);
    expect(saved.personalDisplay).toEqual(own);
    if (!version)
      view(await reader.edit(id, { personalDisplay: mine }, version + 2));
  }
  expect(view(await reader.get(at)).personalDisplay).toEqual(mine);

  const seen = view(await agent.get(at));
  expect(seen.display).toMatchObject(byProject);
  expect(seen).not.toHaveProperty("personalDisplay");
  for (const body of [{ display: byProject }, { personalDisplay: byProject }])
    expect((await agent.edit(id, body, 5)).status).toBe(403);
});

test("own choices from an older server keep one grouping from one source", async () => {
  const w = await setUpWorkspace();
  const user = await addUser(w, "reader");
  const owner = asReader(w, w.admin);
  const reader = asReader(w, user.credentials);
  const extra = { fieldPriority: false };
  const groupByProject = true;
  for (const [display, left, answered] of [
    [byProject, { taskGrouping: "none" }, noGrouping],
    [byProject, { groupByProject }, {}],
    [{ taskGrouping: "none" }, { groupByProject }, {}],
    [
      byProject,
      { taskGrouping: "team", groupByProject },
      { taskGrouping: "team" },
    ],
  ] as const) {
    const { id } = view(await owner.create({ display, shared: true }), 201);
    await w.pool.query("INSERT INTO view_display VALUES ($1, $2, $3)", [
      id,
      user.id,
      { ...left, ...extra },
    ]);
    const mine = { ...answered, ...extra };
    expect(view(await reader.get(`${path}/${id}`)).personalDisplay).toEqual(
      mine,
    );
    expect(
      view(await reader.edit(id, { personalDisplay: order })).personalDisplay,
    ).toEqual({ ...mine, ...order });
  }
});

test("a client that does not know the grouping by project keeps it, and false ends it", async () => {
  const w = await setUpWorkspace();
  const owner = asReader(w, w.admin);
  const made = view(
    await owner.create({ display: byProject, shared: true }),
    201,
  );
  const { id } = made;
  const { groupByProject: _, ...known } = made.display;
  const own = { fieldPriority: false, taskGrouping: "team" };
  const choose = async (personalDisplay: object, version: number) =>
    view(await owner.edit(id, { personalDisplay }, version)).personalDisplay;
  await choose(own, 1);

  const same = view(await owner.edit(id, { display: known }));
  expect(same).toMatchObject({ version: 1, display: byProject });
  expect(same.personalDisplay).toEqual(own);
  const ordered = {
    display: { ...known, ...order, orderReversed: true },
    personalDisplay: { ...order, orderReversed: true },
    saveTogether: true,
  };
  const saved = view(await owner.edit(id, ordered));
  expect(saved).toMatchObject({ version: 2, display: byProject });
  expect(saved.display.viewOrdering).toBe("dateCreated");
  expect(saved.personalDisplay).toEqual(own);

  const team = { ...known, taskGrouping: "team" };
  expect(view(await owner.edit(id, { display: team }, 2)).version).toBe(3);
  await choose(byProject, 3);
  const echoed = { taskGrouping: "none", ...order };
  expect(await choose(echoed, 3)).toEqual({ ...byProject, ...order });
  expect(await choose(noGrouping, 3)).toEqual({ ...noGrouping, ...order });
  expect(await choose(echoed, 3)).toEqual({ ...noGrouping, ...order });

  await owner.edit(id, { display: { ...known, ...byProject } }, 3);
  const ended = view(
    await owner.edit(id, { display: { ...known, ...noGrouping } }, 4),
  );
  expect(ended.version).toBe(5);
  expect(!!ended.display.groupByProject).toBe(false);
});

const team = { taskGrouping: "team" };
const unmarked = { taskGrouping: "none" };
const refusedGroupings = [
  { groupByProject: true },
  { groupByProject: false },
  { ...team, groupByProject: true },
];
const wholeGroupings = [
  [{}, { taskGrouping: "statusType" }, { taskGrouping: "statusType" }],
  [unmarked, byProject, noGrouping],
  [byProject, byProject, byProject],
  [noGrouping, noGrouping, noGrouping],
  [team, team, team],
  [{ ...team, groupByProject: false }, team, team],
] as const;

test("a display is saved only with a whole grouping, and a refusal changes nothing", async () => {
  const w = await setUpWorkspace();
  const owner = asReader(w, w.admin);
  const shown = { layout: "list", fieldPriority: false };
  const own = { taskGrouping: "priority", fieldLabels: false };
  const marked = (display: { groupByProject?: boolean | undefined }) => ({
    ...display,
    groupByProject: !!display.groupByProject,
  });
  const start = async (grouping: object) => {
    const display = { ...shown, ...grouping };
    const { id } = view(await owner.create({ display }), 201);
    const before = view(await owner.edit(id, { personalDisplay: own }));
    expect(before.personalDisplay).toEqual(own);
    return before;
  };
  for (const [at, grouping] of [byProject, team].entries()) {
    const kept = await start(grouping);
    const read = async () => (await owner.get(`${path}/${kept.id}`)).body;
    const before = await read();
    for (const sent of refusedGroupings)
      for (const body of [
        { display: sent },
        { display: { ...shown, ...sent } },
        { display: sent, personalDisplay: order, saveTogether: true },
        { personalDisplay: sent },
        { personalDisplay: { ...order, ...sent } },
      ]) {
        const refused = await owner.edit(kept.id, body);
        expect(refused.status, JSON.stringify(body)).toBe(400);
        expect(await read()).toEqual(before);
      }
    for (const [sent, ...results] of wholeGroupings) {
      const { id, display } = await start(grouping);
      const saved = view(
        await owner.edit(id, { display: { ...shown, ...sent } }),
      );
      const next = marked({
        ...display,
        groupByProject: false,
        ...results[at],
      });
      const same = isDeepStrictEqual(next, marked(display));
      expect(marked(saved.display), JSON.stringify(sent)).toEqual(next);
      expect(saved.version).toBe(same ? 1 : 2);
      expect(saved.personalDisplay).toEqual(same ? own : {});
    }
  }
  const all = (await owner.get(path)).body;
  for (const display of refusedGroupings)
    expect((await owner.create({ display })).status).toBe(400);
  expect((await owner.get(path)).body).toEqual(all);
});

test("a display without a grouping fills in every option that it leaves out", async () => {
  const w = await setUpWorkspace();
  const owner = asReader(w, w.admin);
  const standard = view(await owner.create(), 201).display;
  const display = { ...byProject, layout: "list", fieldLabels: false };
  const { id } = view(await owner.create({ display }), 201);
  view(await owner.edit(id, { personalDisplay: team }));
  const partial = { fieldPriority: false };
  const saved = view(await owner.edit(id, { display: partial }));
  expect(saved.display).toEqual({ ...standard, ...partial });
  expect(saved.personalDisplay).toEqual({});
});

test("two people who save different groupings at once do not mix them", async () => {
  const w = await setUpWorkspace();
  const owner = asReader(w, w.admin);
  const reader = asReader(w, (await addUser(w, "reader")).credentials);
  const { id, display } = view(await owner.create({ shared: true }), 201);
  const own = { fieldPriority: false };
  const team = { taskGrouping: "team" };
  for (const caller of [owner, reader])
    view(await caller.edit(id, { personalDisplay: own }));
  const sent = await Promise.all(
    (
      [
        [owner, byProject],
        [reader, team],
      ] as const
    ).map(([caller, grouping]) =>
      caller.edit(id, {
        display: { ...display, ...grouping },
        personalDisplay: grouping,
        saveTogether: true,
      }),
    ),
  );
  expect(sent.map(({ status }) => status).toSorted()).toEqual([200, 412]);
  const saved = view(await owner.get(`${path}/${id}`));
  const won = sent[0]?.status === 200 ? byProject : team;
  expect(saved.version).toBe(2);
  expect(saved.display).toEqual({ ...display, ...won });
  for (const caller of [owner, reader])
    expect(view(await caller.get(`${path}/${id}`)).personalDisplay).toEqual(
      own,
    );
});

test("own choices beside other fields are refused unless the request asks to save them together", async () => {
  const w = await setUpWorkspace();
  const owner = asReader(w, w.admin);
  const { id, display } = view(await owner.create(), 201);
  const choice = { personalDisplay: { taskGrouping: "team" } };
  const before = view(await owner.edit(id, choice));
  for (const fields of [
    { name: "Changed" },
    { display: { ...display, ...order } },
    { filter: [is("label", randomUUID())] },
    { removeFields: [] },
    { name: "Changed", saveTogether: false },
  ])
    for (const version of [1, 2])
      for (const personalDisplay of [order, {}]) {
        const body = { ...fields, personalDisplay };
        expect((await owner.edit(id, body, version)).status).toBe(403);
      }
  expect(view(await owner.get(`${path}/${id}`))).toEqual(before);
  const together = { saveTogether: true };
  expect(view(await owner.edit(id, { ...choice, ...together }))).toEqual(
    before,
  );
  const cleared = { display: { ...display, ...order }, ...together };
  expect(view(await owner.edit(id, cleared)).personalDisplay).toEqual({});
});

test("a save of a view with own choices needs the right to both", async () => {
  const w = await setUpWorkspace();
  const owner = asReader(w, w.admin);
  const scopes = ["read", "tasks:write"];
  const key = asReader(w, await personalToken(w, w.admin, scopes));
  const agent = asReader(w, await agentToken(w, await addAgent(w, "bot")));
  const shared = view(await owner.create({ shared: true }), 201);
  const agents = view(await agent.create(), 201);
  const saved = { name: "Changed", personalDisplay: { taskGrouping: "team" } };
  const body = { ...saved, saveTogether: true };
  for (const [caller, { id }] of [
    [key, shared],
    [agent, shared],
    [agent, agents],
  ] as const) {
    const before = (await caller.get(`${path}/${id}`)).body;
    expect((await caller.edit(id, body)).status).toBe(403);
    expect((await caller.get(`${path}/${id}`)).body).toEqual(before);
  }
  const own = view(await key.create(), 201);
  expect(view(await key.edit(own.id, body))).toMatchObject(saved);
});

test.each([
  [
    { name: "Open" },
    '{"name":"Open","shared":false,"filter":[],"display":{"layout":"board","taskGrouping":"statusType","viewOrdering":"priority","fieldPriority":true,"fieldAssignee":true,"fieldLabels":true,"showEmptyGroupsList":false,"showEmptyGroupsBoard":true,"showCompletedTasks":"all"},"viewType":"allTasks","timeZone":"UTC"}',
  ],
  [
    { name: "Open", display: { layout: "list" } },
    '{"name":"Open","shared":false,"filter":[],"display":{"layout":"list","taskGrouping":"statusType","viewOrdering":"priority","fieldPriority":true,"fieldAssignee":true,"fieldLabels":true,"showEmptyGroupsList":false,"showEmptyGroupsBoard":true,"showCompletedTasks":"all"},"viewType":"allTasks","timeZone":"UTC"}',
  ],
  [
    { name: "Open", display: { taskGrouping: "none" } },
    '{"name":"Open","shared":false,"filter":[],"display":{"layout":"board","taskGrouping":"none","viewOrdering":"priority","fieldPriority":true,"fieldAssignee":true,"fieldLabels":true,"showEmptyGroupsList":false,"showEmptyGroupsBoard":true,"showCompletedTasks":"all"},"viewType":"allTasks","timeZone":"UTC"}',
  ],
  [
    {
      name: "Open",
      display: {
        showCompletedTasks: "none",
        fieldLabels: false,
        ...order,
        orderReversed: true,
        taskGrouping: "none",
      },
    },
    '{"name":"Open","shared":false,"filter":[],"display":{"layout":"board","taskGrouping":"none","viewOrdering":"dateCreated","fieldPriority":true,"fieldAssignee":true,"fieldLabels":false,"showEmptyGroupsList":false,"showEmptyGroupsBoard":true,"orderByTimeInStatus":false,"orderByRecentlyFinished":false,"orderReversed":true,"showCompletedTasks":"none"},"viewType":"allTasks","timeZone":"UTC"}',
  ],
])(
  "a create of %j keeps the fingerprint by which a repeat is known",
  async (body, known) => {
    const w = await setUpWorkspace();
    const key = "create";
    view(await asReader(w, w.admin).create(body, key), 201);
    const { rows } = await w.pool.query(
      "SELECT fingerprint FROM idempotency_key WHERE key = $1",
      [key],
    );
    expect(rows).toEqual([{ fingerprint: sha256(`POST ${path}\n${known}`) }]);
  },
);

test("two readers see their own teams on read, edit, task pages and create replay", async () => {
  const w = await setUpWorkspace();
  const user = await addUser(w, "reader");
  const editor = asReader(w, user.credentials);
  const owner = asReader(w, w.admin);
  const eng = await createProject(w, w.admin, "ENG");
  const ops = await createProject(w, w.admin, "OPS");
  for (const team of [eng, ops]) await setMember(w, team.key, user.id);
  const label = await send(w.app, "POST", "/api/v1/labels", {
    as: w.admin,
    body: { name: "Bug", teamId: ops.id, color: "#eb5757" },
  });
  const bug = (label.body as { id: string }).id;
  const status = await statusIdOf(w, "OPS", "started");
  const hidden = result(
    await outcomes(w, w.admin).create({ name: "Hidden", leadTeamId: ops.id }),
    201,
  );
  const common = result(
    await outcomes(w, w.admin).create({
      name: "Visible",
      leadTeamId: eng.id,
      teamIds: [ops.id],
    }),
    201,
  );
  const filter = [
    is("team", eng.id, ops.id),
    is("label", bug),
    is("status", status),
    is("project", hidden.id, common.id),
  ];
  const body = { shared: true, filter, timeZone: "Asia/Tokyo" };
  const saved = view(await editor.create(body, "save"), 201);
  await newTask(w, w.admin, {
    projectId: ops.id,
    title: "Second",
    statusId: status,
    labelIds: [bug],
    outcomeId: hidden.id,
  });
  for (const title of ["First", "Third"])
    await newTask(w, w.admin, { projectId: eng.id, title });
  await act(w, w.admin, "DELETE", `/api/v1/teams/OPS/members/${user.id}`);
  const url = `${path}/${saved.id}`;
  const visible = [
    is("team", eng.id),
    is("label"),
    is("status"),
    is("project", common.id),
  ];
  const read = view(await editor.get(url));
  expect(read).toMatchObject({ filter: visible, missing: [] });
  const replaceStored = (value: unknown) =>
    w.pool.query("UPDATE saved_view SET filter=$1 WHERE id=$2", [
      JSON.stringify(value),
      saved.id,
    ]);
  await replaceStored([
    is("team", eng.id, randomUUID()),
    is("label", randomUUID()),
    is("status", randomUUID()),
    is("project", randomUUID(), common.id),
  ]);
  expect(view(await editor.get(url))).toEqual(read);
  await replaceStored(filter);
  expect((await editor.get(path)).body).toEqual({
    data: [{ ...saved, filter: visible }],
    nextCursor: null,
  });
  expect(view(await editor.create(body, "save"), 201)).toEqual(read);
  expect((await editor.tasks(saved.id)).body).toMatchObject({ data: [] });
  expect((await owner.tasks(saved.id)).body).toMatchObject({
    data: [{ title: "Second" }],
  });
  for (const [field, id] of [
    ["team", ops.id],
    ["status", status],
    ["label", bug],
    ["project", hidden.id],
  ] as const) {
    const write = async (value: string) =>
      editor.edit(saved.id, { filter: [is(field, value)] });
    const denied = await write(id);
    expect(denied.status).toBe(400);
    expect(denied.body).toEqual((await write(randomUUID())).body);
  }
  await act(w, w.admin, "POST", "/api/v1/labels", {
    name: "Bug",
    color: "#eb5757",
    replaceProjectLabels: true,
  });
  expect(view(await owner.get(url))).toMatchObject({
    version: 1,
    filter: [filter[0], is("label"), filter[2], filter[3]],
  });
  const patch = {
    removeFields: ["label", "status", "project"],
    filter: [is("statusType", "backlog", "unstarted", "started")],
  };
  const { components } = openApiDocument();
  const schema = {
    $ref: "#/components/schemas/UpdateWorkspaceView",
    components,
  };
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  expect(validate(patch)).toMatchObject({ valid: true });
  expect(validate({ teamId: eng.id }).valid).toBe(false);
  const updated = view(await editor.edit(saved.id, patch));
  expect(updated.filter).toEqual([is("team", eng.id), ...patch.filter]);
  expect(view(await owner.get(url)).filter).toEqual([
    filter[0],
    ...patch.filter,
  ]);
  expect((await owner.edit(saved.id, { name: "Late" })).status).toBe(412);
  const tasks = TaskListPage.parse(
    (await editor.tasks(saved.id, "&limit=1")).body,
  );
  expect(tasks.view).toEqual({ id: saved.id, version: 2 });
  expect(tasks.nextCursor).toBeTruthy();
  const more = `&cursor=${tasks.nextCursor}`;
  expect(
    (await editor.tasks(saved.id, `${more}&statusType=started`)).status,
  ).toBe(400);
  expect((await editor.tasks(saved.id, more)).body).toMatchObject({
    data: [{ title: "First" }],
  });
  view(await editor.edit(saved.id, { filter: [is("team", eng.id)] }, 2));
  expect(view(await owner.get(url)).filter[0]).toEqual(is("team", eng.id));
  expect((await editor.tasks(saved.id, more)).status).toBe(400);
});

test("shared workspace filter edits create a version for visible readers", async () => {
  const w = await setUpWorkspace();
  const reader = await addUser(w, "reader");
  const visible = await createProject(w, w.admin, "ENG");
  const hidden = await createProject(w, w.admin, "OPS");
  await setMember(w, visible.key, reader.id);
  const owner = asReader(w, w.admin);
  const editor = asReader(w, reader.credentials);
  const withHidden = view(
    await owner.create({
      name: "With hidden team",
      shared: true,
      filter: [is("team", visible.id, hidden.id)],
    }),
    201,
  );
  const visibleOnly = view(
    await owner.create({
      name: "Visible team",
      shared: true,
      filter: [is("team", visible.id)],
    }),
    201,
  );
  await w.pool.query(
    "UPDATE saved_view SET updated_at='2000-01-01T00:00:00Z' WHERE id=ANY($1::uuid[])",
    [[withHidden.id, visibleOnly.id]],
  );
  const beforeHidden = view(await editor.get(`${path}/${withHidden.id}`));
  const beforeVisible = view(await editor.get(`${path}/${visibleOnly.id}`));
  const filter = [is("team", visible.id)];
  const updatedHidden = view(await editor.edit(withHidden.id, { filter }));
  const updatedVisible = view(await editor.edit(visibleOnly.id, { filter }));
  expect(updatedHidden.version).toBe(2);
  expect(updatedVisible.version).toBe(2);
  expect(updatedHidden.updatedAt).not.toBe(beforeHidden.updatedAt);
  expect(updatedVisible.updatedAt).not.toBe(beforeVisible.updatedAt);
  expect(updatedHidden.updatedById).toBe(reader.id);
  expect(updatedVisible.updatedById).toBe(reader.id);
  expect(updatedHidden).toEqual({
    ...updatedVisible,
    id: updatedHidden.id,
    name: updatedHidden.name,
    createdAt: updatedHidden.createdAt,
    updatedAt: updatedHidden.updatedAt,
  });
  expect(
    view(await editor.edit(withHidden.id, { removeFields: ["priority"] }, 2)),
  ).toEqual(updatedHidden);
});

test("team routes and default stars stay separate through deletion, restore and purge", async () => {
  const w = await setUpWorkspace();
  const owner = asReader(w, w.admin);
  const team = await createProject(w, w.admin, "OPS");
  await newTask(w, w.admin, { projectId: team.id, title: "Work" });
  const teamView = SavedView.parse(
    (
      await send(w.app, "POST", "/api/v1/views", {
        as: w.admin,
        body: { teamId: team.id, name: "Team" },
      })
    ).body,
  );
  const saved = view(
    await owner.create({ filter: [is("team", team.id)] }),
    201,
  );
  const url = `${path}/${saved.id}`;
  const next = view(await owner.create({ name: "Newer" }), 201);
  const first = (await owner.get(`${path}?limit=1`)).body as {
    data: WorkspaceView[];
    nextCursor: string;
  };
  expect(first.data).toEqual([next]);
  expect((await owner.get(`${path}?cursor=${first.nextCursor}`)).body).toEqual({
    data: [saved],
    nextCursor: null,
  });
  const added = await owner.star(saved.id);
  expect(added.status, added.text).toBe(201);
  const star = Favorite.parse(added.body);
  expect(star.path).toBe(`/views/${saved.id}`);
  expect((await owner.get("/api/v1/favorites")).body).toEqual({ data: [] });
  expect((await owner.get("/api/v1/views?limit=1")).body).toEqual({
    data: [teamView],
    nextCursor: null,
  });
  for (const wrong of [`/api/v1/views/${saved.id}`, `${path}/${teamView.id}`]) {
    for (const method of ["GET", "PATCH", "DELETE"]) {
      const result = await send(w.app, method, wrong, {
        as: w.admin,
        headers: { "If-Match": '"1"' },
        ...(method === "PATCH" && { body: { name: "Changed" } }),
      });
      expect(result.status).toBe(404);
    }
  }
  const check = async (active: boolean) => {
    expect(view(await owner.get(url))).toMatchObject({
      filter: [is("team", ...(active ? [team.id] : []))],
      missing: [],
    });
    expect(
      (await owner.get("/api/v1/favorites?workspaceViews=true")).body,
    ).toEqual({ data: [star] });
    expect((await owner.tasks(saved.id)).body).toMatchObject({
      data: active ? [{ title: "Work" }] : [],
    });
    if (!active) {
      const write = (id: string) =>
        owner.edit(saved.id, { filter: [is("team", id)] });
      expect((await write(team.id)).status).toBe(400);
      expect((await write(team.id)).body).toEqual(
        (await write(randomUUID())).body,
      );
    }
  };
  const expire = () =>
    w.pool.query(
      "UPDATE project SET deleted_at=now()-interval '31 days', deletion_deadline=now()-interval '1 day', deletion_generation=1 WHERE id=$1",
      [team.id],
    );
  await expire();
  await check(false);
  await w.pool.query(
    "UPDATE project SET deleted_at=null, deletion_deadline=null WHERE id=$1",
    [team.id],
  );
  await check(true);
  await expire();
  await purgeDueTeams(database(w.pool));
  expect(
    (
      await w.pool.query(
        "SELECT removal_finished_at FROM project WHERE id=$1",
        [team.id],
      )
    ).rows[0].removal_finished_at,
  ).not.toBeNull();
  await check(false);
  await act(w, w.admin, "DELETE", `/api/v1/favorites/${star.id}`);
  expect(
    (await owner.get("/api/v1/favorites?workspaceViews=true")).body,
  ).toEqual({ data: [] });
});
