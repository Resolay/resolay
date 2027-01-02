import { randomUUID } from "node:crypto";
import {
  type ProblemSlug,
  page,
  problemType,
  SavedView,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { type Credentials, type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  adminId,
  agentToken,
  changeVisibility,
  createProject,
  joinAsOwner,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import {
  act,
  addStatus,
  newTask,
  person,
  refused,
  statusIdOf,
} from "./task-fixtures.ts";

type Access = { as: Credentials; mcpEndpoint?: "/mcp" };
type Body = Record<string, unknown>;

function views({ app }: Workspace, access: Access) {
  const at = (id: string) => `/api/v1/views/${id}`;
  return {
    list: (query = "") => send(app, "GET", `/api/v1/views${query}`, access),
    get: (id: string) => send(app, "GET", at(id), access),
    create: (body: Body, key?: string) =>
      send(app, "POST", "/api/v1/views", {
        ...access,
        body: { name: "Bugs", ...body },
        headers: key ? { "Idempotency-Key": key } : {},
      }),
    edit: (id: string, body: Body, match?: string) =>
      send(app, "PATCH", at(id), {
        ...access,
        body,
        headers: match ? { "If-Match": match } : {},
      }),
    remove: (id: string, match?: string) =>
      send(app, "DELETE", at(id), {
        ...access,
        headers: match ? { "If-Match": match } : {},
      }),
    tasks: (id: string, more = "") =>
      send(app, "GET", `/api/v1/tasks?view=${id}${more}`, access),
  };
}

function result(sent: Sent, status = 200): SavedView {
  expect(sent.status, sent.text).toBe(status);
  const view = SavedView.parse(sent.body);
  expect(sent.headers.get("ETag")).toBe(`"${view.version}"`);
  return view;
}

function listed(sent: Sent) {
  expect(sent.status, sent.text).toBe(200);
  const { data, nextCursor } = page(SavedView).parse(sent.body);
  return { ids: data.map(({ id }) => id), nextCursor };
}

async function world() {
  const workspace = await setUpWorkspace();
  const lead = await person(workspace, "lead");
  const mia = await person(workspace, "mia");
  const vera = await person(workspace, "vera");
  const eng = await createProject(workspace, lead.credentials, "ENG");
  const ops = await createProject(workspace, lead.credentials, "OPS");
  await setMember(workspace, "ENG", mia.id, "member", lead.credentials);
  const label = async (
    name: string,
    teamId?: string,
    as = lead.credentials,
  ) => {
    const sent = await send(workspace.app, "POST", "/api/v1/labels", {
      as,
      body: { name, color: "#eb5757", ...(teamId ? { teamId } : {}) },
    });
    expect(sent.status, sent.text).toBe(201);
    return (sent.body as { id: string }).id;
  };
  const as = (credentials: Credentials) =>
    views(workspace, { as: credentials });
  return {
    workspace,
    lead: { ...lead, ...as(lead.credentials) },
    mia: { ...mia, ...as(mia.credentials) },
    vera: { ...vera, ...as(vera.credentials) },
    root: as(workspace.admin),
    eng,
    ops,
    label,
    open: (visibility: "public" | "private") =>
      changeVisibility(workspace, lead.credentials, "ENG", visibility),
  };
}

const levels = {
  none: {
    listed: false,
    get: 404,
    sharedTasks: 404,
    othersPersonalTasks: 404,
    createPersonal: 404,
    createShared: 404,
    editShared: 404,
    makeOthersPersonal: 404,
    deleteOthersShared: 404,
  },
  visitor: {
    listed: true,
    get: 200,
    sharedTasks: ["Bug"],
    othersPersonalTasks: 404,
    ownTasks: ["Chore", "Bug"],
    createPersonal: 201,
    createShared: 403,
    editShared: 403,
    makeOthersPersonal: 403,
    deleteOthersShared: 403,
    editOwn: 200,
    shareOwn: 403,
    deleteOwn: 204,
  },
  member: {
    listed: true,
    get: 200,
    sharedTasks: ["Bug"],
    othersPersonalTasks: 404,
    ownTasks: ["Chore", "Bug"],
    createPersonal: 201,
    createShared: 201,
    editShared: 200,
    makeOthersPersonal: 403,
    deleteOthersShared: 403,
    editOwn: 200,
    shareOwn: 200,
    unshareOwn: 200,
    shareOwnAgain: 200,
    deleteOwn: 204,
  },
  manager: {
    listed: true,
    get: 200,
    sharedTasks: ["Bug"],
    othersPersonalTasks: 404,
    ownTasks: ["Chore", "Bug"],
    createPersonal: 201,
    createShared: 201,
    editShared: 200,
    makeOthersPersonal: 403,
    deleteOthersShared: 204,
    editOwn: 200,
    shareOwn: 200,
    unshareOwn: 200,
    shareOwnAgain: 200,
    deleteOwn: 204,
  },
} as const;

type Level = keyof typeof levels;

const callers: [name: string, inPrivate: Level, inPublic: Level][] = [
  ["Manager, session", "manager", "manager"],
  ["Member, session", "member", "member"],
  ["Member, key", "member", "member"],
  ["Member, MCP client", "member", "member"],
  ["Visitor, session", "none", "visitor"],
  ["Visitor, key", "none", "none"],
  ["Visitor, MCP client", "none", "none"],
  ["admin not joined, session", "none", "visitor"],
  ["admin not joined, key", "none", "none"],
  ["admin not joined, key with admin", "none", "visitor"],
  ["admin joined as Member, session", "manager", "manager"],
  ["admin joined as Member, key", "member", "member"],
  ["owner not joined, session", "none", "visitor"],
  ["owner not joined, key", "none", "none"],
  ["owner not joined, key with admin", "none", "visitor"],
  ["owner not joined, MCP client", "none", "none"],
  ["agent, Member", "member", "member"],
  ["agent, Manager", "manager", "manager"],
  ["agent not joined", "none", "none"],
];

test.each(["private", "public"] as const)(
  "in a %s team each caller sees and changes views as its level there allows",
  async (visibility) => {
    const { workspace, lead, mia, vera, eng, ops, open } = await world();
    const ada = await adminWhoIsNotAnOwner(workspace, "ada");
    const alma = await adminWhoIsNotAnOwner(workspace, "alma");
    await setMember(workspace, "ENG", alma.id, "member", lead.credentials);
    const rootId = await adminId(workspace);
    const agent = async (handle: string, role?: "member" | "admin") => {
      const added = await addAgent(workspace, handle);
      if (role)
        await setMember(workspace, "ENG", added.id, role, lead.credentials);
      return { as: await agentToken(workspace, added) };
    };
    const key = async (as: Credentials, ...more: string[]) => ({
      as: await personalToken(workspace, as, ["read", "tasks:write", ...more]),
    });
    const mcp = async (id: string): Promise<Access> => ({
      as: await oauthToken(workspace, id),
      mcpEndpoint: "/mcp",
    });
    const root = workspace.admin;
    const access: Record<string, Access> = {
      "Manager, session": { as: lead.credentials },
      "Member, session": { as: mia.credentials },
      "Member, key": await key(mia.credentials),
      "Member, MCP client": await mcp(mia.id),
      "Visitor, session": { as: vera.credentials },
      "Visitor, key": await key(vera.credentials),
      "Visitor, MCP client": await mcp(vera.id),
      "admin not joined, session": { as: ada.credentials },
      "admin not joined, key": await key(ada.credentials),
      "admin not joined, key with admin": await key(ada.credentials, "admin"),
      "admin joined as Member, session": { as: alma.credentials },
      "admin joined as Member, key": await key(alma.credentials),
      "owner not joined, session": { as: root },
      "owner not joined, key": await key(root),
      "owner not joined, key with admin": await key(root, "admin"),
      "owner not joined, MCP client": await mcp(rootId),
      "agent, Member": await agent("helper", "member"),
      "agent, Manager": await agent("chief", "admin"),
      "agent not joined": await agent("stray"),
    };
    const other = await person(workspace, "other");
    await setMember(workspace, "ENG", other.id, "member", lead.credentials);
    const others = views(workspace, { as: other.credentials });
    await open(visibility);
    const teamId = eng.id;
    for (const [projectId, title, priority] of [
      [eng.id, "Bug", 1],
      [eng.id, "Chore", 4],
      [ops.id, "Elsewhere", 1],
    ])
      await newTask(workspace, lead.credentials, {
        projectId,
        title,
        priority,
      });
    const filter = [{ field: "priority", operator: "is", values: ["1"] }];
    const personal = result(await others.create({ teamId }), 201).id;
    const observed: Record<string, unknown> = {};
    for (const [name] of callers) {
      const api = views(workspace, access[name] as Access);
      const shared = result(
        await others.create({ teamId, shared: true, filter }),
        201,
      );
      const made = await api.create({ teamId });
      const own = (made.body as { id: string }).id;
      const status = async (sent: Promise<Sent>) => (await sent).status;
      const tasks = async (id: string) => {
        const sent = await api.tasks(id);
        if (sent.status !== 200) return sent.status;
        const { data } = sent.body as { data: { title: string }[] };
        return data.map(({ title }) => title);
      };
      const seen: Record<string, unknown> = {
        listed: listed(await api.list()).ids.includes(shared.id),
        get: await status(api.get(shared.id)),
        sharedTasks: await tasks(shared.id),
        othersPersonalTasks: await tasks(personal),
        createPersonal: made.status,
        createShared: await status(api.create({ teamId, shared: true })),
        editShared: await status(api.edit(shared.id, { name: "Renamed" })),
        makeOthersPersonal: await status(
          api.edit(shared.id, { shared: false }),
        ),
        deleteOthersShared: await status(api.remove(shared.id)),
      };
      if (made.status === 201) {
        seen.ownTasks = await tasks(own);
        seen.editOwn = await status(api.edit(own, { name: "Mine" }));
        seen.shareOwn = await status(api.edit(own, { shared: true }));
        if (seen.shareOwn === 200) {
          seen.unshareOwn = await status(api.edit(own, { shared: false }));
          seen.shareOwnAgain = await status(api.edit(own, { shared: true }));
        }
        seen.deleteOwn = await status(api.remove(own));
      }
      observed[name] = seen;
    }
    expect(observed).toEqual(
      Object.fromEntries(
        callers.map(([name, inPrivate, inPublic]) => [
          name,
          levels[visibility === "private" ? inPrivate : inPublic],
        ]),
      ),
    );
  },
  60_000,
);

test("a hidden, a deleted and an absent view get one 404 on every route, before a refusal that would tell them apart", async () => {
  const { workspace, lead, mia, vera, root, eng, ops, label, open } =
    await world();
  await open("public");
  const foreign = await label("bug", ops.id);
  const make = async (api: typeof mia, body: Body) =>
    result(await api.create(body), 201).id;
  const deleted = await make(mia, { teamId: eng.id });
  expect((await mia.remove(deleted)).status).toBe(204);
  const personal = await make(mia, { teamId: eng.id });
  const inPrivate = await make(lead, { teamId: ops.id, shared: true });
  const answers = async (api: ReturnType<typeof views>, id: string) => {
    const filter = [{ field: "label", operator: "is", values: [foreign] }];
    const sent = [
      await api.get(id),
      await api.edit(id, { name: "New" }),
      await api.edit(id, { shared: true }),
      await api.edit(id, { name: "New" }, '"9"'),
      await api.edit(id, { filter }),
      await api.remove(id),
      await api.tasks(id),
      await api.tasks(id, "&cursor=x"),
      await api.tasks(id, "&sort=myActivityAt"),
    ];
    return sent.map(({ status, body, headers }) => [
      status,
      body,
      headers.get("ETag"),
    ]);
  };
  const absent = await answers(vera, randomUUID());
  expect(absent.map(([status]) => status)).toEqual(absent.map(() => 404));
  const visitorKey = await personalToken(workspace, vera.credentials, [
    "read",
    "tasks:write",
  ]);
  const shared = await make(mia, { teamId: eng.id, shared: true });
  await workspace.pool.query("UPDATE saved_view SET filter = $1", [
    JSON.stringify([{ field: "estimate", operator: "is", values: ["1"] }]),
  ]);
  refused(await mia.tasks(personal, "&cursor=x"), "view-filter-unsupported");
  for (const [name, api, id] of [
    ["another person's personal view", vera, personal],
    ["the same, for the Manager", lead, personal],
    ["the same, for a workspace owner", root, personal],
    ["a deleted view", mia, deleted],
    ["a view of a private team", vera, inPrivate],
    ["a public team, with a key", views(workspace, { as: visitorKey }), shared],
  ] as const) {
    expect(await answers(api, id), name).toEqual(absent);
  }
  const toTeam = async (teamId: string) => {
    const { status, body } = await vera.create({ teamId, shared: true });
    return [status, body];
  };
  expect(await toTeam(ops.id)).toEqual(await toTeam(randomUUID()));
  refused(await vera.list("?team=OPS"), "not-found");
  refused(await vera.list("?team=NONE"), "not-found");
  expect(listed(await vera.list()).ids).toEqual([shared]);
}, 30_000);

test.each<
  [
    string,
    (at: Awaited<ReturnType<typeof world>>, id: string) => Promise<unknown>,
  ]
>([
  ["the team became private", ({ open }) => open("private")],
  ["the view was deleted", ({ vera }, id) => vera.remove(id)],
])(
  "a repeated create answers 404 once %s, and the stored view until then",
  async (name, change) => {
    const at = await world();
    const { vera, eng, open } = at;
    await open("public");
    const body = { teamId: eng.id };
    const first = await vera.create(body, "once");
    const { id } = result(first, 201);
    const again = await vera.create(body, "once");
    expect([again.status, again.body]).toEqual([201, first.body]);
    expect(again.headers.get("Idempotency-Replayed")).toBe("true");
    refused(
      await vera.create({ ...body, name: "Other" }, "once"),
      "idempotency-key-reused",
    );
    await change(at, id);
    const repeated = await vera.create(body, "once");
    refused(repeated, "not-found");
    expect(repeated.headers.has("Idempotency-Replayed")).toBe(false);
    refused(
      await vera.create({ ...body, name: "Other" }, "once"),
      name === "the view was deleted" ? "idempotency-key-reused" : "not-found",
    );
  },
  30_000,
);

test("a repeated create answers 404 to a narrower key of the same person", async () => {
  const { workspace, vera, eng, open } = await world();
  await open("public");
  const narrow = await personalToken(workspace, vera.credentials, [
    "read",
    "tasks:write",
  ]);
  const body = { teamId: eng.id };
  result(await vera.create(body, "once"), 201);
  refused(
    await views(workspace, { as: narrow }).create(body, "once"),
    "not-found",
  );
}, 30_000);

test.each([
  ["deactivated", "UPDATE actor SET deactivated_at = now() WHERE id = $1"],
  [
    "no longer a workspace admin",
    "UPDATE app_user SET role = 'member' WHERE actor_id = $1",
  ],
])(
  "a key with admin in a public team reads no view once its person is %s, also when the request began before",
  async (_, change) => {
    const { workspace, lead, eng, open } = await world();
    const ada = await adminWhoIsNotAnOwner(workspace, "ada");
    const as = await personalToken(workspace, ada.credentials, [
      "read",
      "tasks:write",
      "admin",
    ]);
    const api = views(workspace, { as });
    await open("public");
    const body = { teamId: eng.id, shared: true };
    const { id } = result(await lead.create(body), 201);
    result(await api.get(id));
    const own = { teamId: eng.id };
    result(await api.create(own, "once"), 201);
    const during = async (request: () => Promise<Sent>) => {
      const sent = await requestDuringChange(workspace, {
        lock: (tx) =>
          tx.execute(
            sql`LOCK TABLE rate_limit_bucket IN ACCESS EXCLUSIVE MODE`,
          ),
        request,
        beforeCommit: () => workspace.pool.query(change, [ada.id]),
      });
      await workspace.pool.query(
        "UPDATE actor SET deactivated_at = null WHERE id = $1",
        [ada.id],
      );
      await workspace.pool.query(
        "UPDATE app_user SET role = 'admin' WHERE actor_id = $1",
        [ada.id],
      );
      return sent;
    };
    refused(await during(() => api.get(id)), "not-found");
    refused(await during(() => api.tasks(id)), "not-found");
    refused(await during(() => api.create(own, "once")), "not-found");
    const list = await during(() => api.list());
    if (list.status === 200) expect(listed(list).ids).toEqual([]);
    else refused(list, "not-found");
  },
  30_000,
);

test("a new view starts personal, with every display option and no condition, and a list pages through what the caller can read", async () => {
  const { lead, mia, eng, ops } = await world();
  const made = result(await mia.create({ teamId: eng.id }), 201);
  expect(made).toEqual({
    id: made.id,
    teamId: eng.id,
    ownerId: mia.id,
    name: "Bugs",
    shared: false,
    viewType: "allTasks",
    filter: [],
    display: {
      layout: "list",
      taskGrouping: "status",
      viewOrdering: "priority",
      fieldPriority: true,
      fieldAssignee: true,
      fieldLabels: true,
      showEmptyGroupsList: false,
      showEmptyGroupsBoard: true,
    },
    timeZone: "UTC",
    missing: [],
    version: 1,
    createdAt: made.createdAt,
    updatedAt: made.createdAt,
    updatedById: mia.id,
  });
  const board = { layout: "board", fieldLabels: false };
  const changed = result(await mia.edit(made.id, { display: board }));
  expect(changed.display).toEqual({ ...made.display, ...board });
  const timed = {
    orderByTimeInStatus: true,
    orderByRecentlyFinished: true,
    fieldTimeInStatus: false,
    showTimeline: true,
  };
  const ordered = result(await mia.edit(made.id, { display: timed }));
  expect(ordered.display).toEqual({ ...made.display, ...timed });
  const less = { fieldLabels: false };
  const replaced = result(await mia.edit(made.id, { display: less }));
  expect(replaced.display).toEqual({ ...made.display, ...less });

  const inEng = result(await lead.create({ teamId: eng.id }), 201).id;
  const inOps = result(await lead.create({ teamId: ops.id }), 201).id;
  const last = result(await lead.create({ teamId: eng.id }), 201).id;
  const first = listed(await lead.list("?limit=2"));
  expect(first.ids).toEqual([last, inOps]);
  const rest = await lead.list(`?limit=2&cursor=${first.nextCursor}`);
  expect(listed(rest)).toEqual({ ids: [inEng], nextCursor: null });
  expect(listed(await lead.list("?team=OPS")).ids).toEqual([inOps]);
  refused(await lead.list("?cursor=x"), "validation");
}, 30_000);

test("a malformed view is refused", async () => {
  const { mia, eng } = await world();
  const is = { field: "priority", operator: "is", values: ["1"] };
  for (const body of [
    { filter: [{ ...is, field: "estimate" }] },
    { filter: [{ ...is, operator: "contains" }] },
    { filter: [{ ...is, exact: true }] },
    { filter: [{ ...is, values: [] }] },
    { filter: [{ ...is, values: ["5"] }] },
    { filter: [{ ...is, values: Array(101).fill("1") }] },
    { filter: [is, { ...is, operator: "isNot" }] },
    { filter: { priority: ["1"] } },
    { display: { layout: "calendar" } },
    { display: { zoom: 2 } },
    { timeZone: "Mars/Olympus" },
    { timeZone: "+09:00" },
    { viewType: "myTasks" },
    { name: " " },
    { name: "x".repeat(81) },
    { projectId: eng.id },
  ]) {
    const sent = await mia.create({ teamId: eng.id, ...body });
    expect(
      [sent.status, (sent.body as Body).type],
      JSON.stringify(body),
    ).toEqual([400, problemType("validation")]);
  }
}, 30_000);

test("a status, label or person from elsewhere is refused like one that does not exist, and a stored one that is gone may stay", async () => {
  const { workspace, lead, mia, vera, eng, ops, label } = await world();
  const { rows } = await workspace.pool.query<{ id: string }>(
    "SELECT id FROM actor WHERE kind = 'system'",
  );
  const review = await addStatus(
    workspace,
    "ENG",
    "Review",
    "started",
    lead.credentials,
  );
  const doomed = await label("bug", eng.id);
  const elsewhere = {
    status: await statusIdOf(workspace, "OPS", "started", lead.credentials),
    label: await label("bug", ops.id),
    assignee: rows[0]?.id as string,
  };
  const known = {
    status: review.id,
    label: doomed,
    assignee: vera.id,
  };
  const only = (field: string, ...values: string[]) => ({
    filter: [{ field, operator: "is", values }],
  });
  for (const [field, foreign] of Object.entries(elsewhere)) {
    const good = known[field as keyof typeof known];
    const answer = async (value: string) => {
      const body = { teamId: eng.id, ...only(field, good, value) };
      const { body: problem } = await mia.create(body);
      return problem;
    };
    const absent = await answer(randomUUID());
    expect(absent, field).toMatchObject({
      status: 400,
      errors: [{ in: "body", pointer: "/filter/0/values/1" }],
    });
    expect(await answer(foreign), field).toEqual(absent);
  }

  const filter = [
    { field: "label", operator: "is", values: [doomed, "none"] },
    { field: "status", operator: "isNot", values: [review.id] },
    { field: "assignee", operator: "is", values: ["me", vera.id] },
  ];
  const { id } = result(
    await mia.create({ teamId: eng.id, shared: true, filter }),
    201,
  );
  const send = (method: string, path: string) =>
    act(workspace, lead.credentials, method, `/api/v1/${path}`);
  await send("DELETE", `labels/${doomed}`);
  const todo = await statusIdOf(workspace, "ENG", "unstarted", mia.credentials);
  await send("DELETE", `statuses/${review.id}?moveTo=${todo}`);
  await workspace.pool.query(
    "UPDATE actor SET deactivated_at = now() WHERE id = $1",
    [vera.id],
  );
  const stale = result(await mia.get(id));
  expect(stale).toMatchObject({
    filter,
    missing: ["label", "status"],
    version: 1,
  });
  const flipped = only("label", doomed).filter.map((at) => ({
    ...at,
    operator: "isNot",
  }));
  expect(result(await mia.edit(id, { filter: flipped }))).toMatchObject({
    filter: flipped,
    missing: ["label"],
    version: 2,
  });
  refused(await mia.edit(id, only("status", doomed)), "validation");
  refused(await mia.edit(id, only("status", review.id)), "validation");
}, 30_000);

test("a stored condition this server does not know is shown and kept whole", async () => {
  const { workspace, mia, eng } = await world();
  const { id } = result(await mia.create({ teamId: eng.id }), 201);
  const filter = [
    { field: "estimate", operator: "between", values: ["1", "3"], unit: "day" },
  ];
  await workspace.pool.query("UPDATE saved_view SET filter = $1", [
    JSON.stringify(filter),
  ]);
  expect(result(await mia.edit(id, { name: "New" })).filter).toEqual(filter);
  expect(result(await mia.get(id)).filter).toEqual(filter);
}, 30_000);

test("If-Match refuses an older version, a write that changes nothing keeps the version, and of two writers one wins", async () => {
  const { workspace, lead, mia, eng } = await world();
  const body = { teamId: eng.id, shared: true };
  const made = result(await mia.create(body), 201);
  const { id, name, filter, display } = made;
  expect(result(await lead.edit(id, { name, filter, display }))).toEqual({
    ...made,
    personalDisplay: {},
  });
  const renamed = result(await lead.edit(id, { name: "New" }, '"1"'));
  expect(renamed).toMatchObject({ version: 2, updatedById: lead.id });
  expect(
    refused(await mia.edit(id, { name: "Old" }, '"1"'), "precondition-failed"),
  ).toMatchObject({ version: 2 });
  expect(result(await mia.edit(id, { name: "Any" }, "*")).version).toBe(3);

  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM saved_view WHERE id = $1 FOR UPDATE", [id]);
  const [first, second] = await runInLockOrder(
    workspace,
    gate,
    () => mia.edit(id, { name: "First" }, '"3"'),
    () => lead.edit(id, { name: "Second" }, '"3"'),
  );
  expect(result(first).version).toBe(4);
  refused(second, "precondition-failed");
  expect(result(await mia.get(id)).name).toBe("First");

  expect(
    refused(await mia.remove(id, '"3"'), "precondition-failed"),
  ).toMatchObject({ version: 4 });
  const again = await heldTransaction(workspace);
  await again.query("SELECT FROM saved_view WHERE id = $1 FOR UPDATE", [id]);
  const [renames, removes] = await runInLockOrder(
    workspace,
    again,
    () => lead.edit(id, { name: "Third" }, '"4"'),
    () => mia.remove(id, '"4"'),
  );
  expect(result(renames).version).toBe(5);
  refused(removes, "precondition-failed");
  expect(result(await mia.get(id)).name).toBe("Third");
  expect((await mia.remove(id, '"5"')).status).toBe(204);
  refused(await mia.get(id), "not-found");
}, 30_000);

test("views follow the visibility of their team and the membership of their owner", async () => {
  const { workspace, lead, mia, vera, eng, open } = await world();
  const teamId = eng.id;
  await open("public");
  const visitors = result(await vera.create({ teamId }), 201).id;
  const own = result(await mia.create({ teamId }), 201).id;
  const shared = result(await mia.create({ teamId, shared: true }), 201).id;
  const seen = async () => ({
    vera: listed(await vera.list()).ids,
    mia: listed(await mia.list()).ids,
    lead: listed(await lead.list()).ids,
  });
  const all = { vera: [shared, visitors], mia: [shared, own], lead: [shared] };
  expect(await seen()).toEqual(all);
  await open("private");
  expect(await seen()).toEqual({ ...all, vera: [] });
  refused(await vera.edit(visitors, { name: "New" }), "not-found");
  await open("public");
  expect(await seen()).toEqual(all);

  await act(
    workspace,
    mia.credentials,
    "DELETE",
    `/api/v1/teams/ENG/members/${mia.id}`,
  );
  expect(await seen()).toEqual(all);
  expect(result(await mia.edit(own, { name: "Kept" })).name).toBe("Kept");
  for (const sent of [
    await mia.edit(shared, { name: "New" }),
    await mia.edit(shared, { shared: false }),
    await mia.remove(shared),
  ])
    refused(sent, "forbidden");
  await open("private");
  expect(await seen()).toEqual({ vera: [], mia: [], lead: [shared] });
  expect(result(await lead.get(shared)).ownerId).toBe(mia.id);
}, 30_000);

test("a save waits for a label before it holds a status", async () => {
  const { workspace, mia, eng, label } = await world();
  const bug = await label("bug", eng.id);
  const todo = await statusIdOf(workspace, "ENG", "unstarted", mia.credentials);
  const filter = [
    { field: "status", operator: "is", values: [todo] },
    { field: "label", operator: "is", values: [bug] },
  ];
  const saved = await requestDuringChange(workspace, {
    lock: (tx) =>
      tx.execute(sql`SELECT FROM label WHERE id = ${bug} FOR UPDATE`),
    request: () => mia.create({ teamId: eng.id, filter }),
    beforeCommit: () =>
      workspace.pool.query(
        "SELECT FROM status WHERE id = $1 FOR UPDATE NOWAIT",
        [todo],
      ),
  });
  expect(result(saved, 201).filter).toEqual(filter);
}, 30_000);

const merges = ["creating", "renaming"] as const;

async function mergeable(merge: (typeof merges)[number]) {
  const at = await world();
  const { workspace, eng, ops, label } = at;
  await joinAsOwner(workspace, eng.key);
  await joinAsOwner(workspace, ops.key);
  const old = await label("bug", eng.id);
  const wide =
    merge === "renaming"
      ? await label("defect", undefined, workspace.admin)
      : null;
  return {
    ...at,
    old,
    wide,
    inOps: await label("bug", ops.id),
    run: () =>
      send(
        workspace.app,
        wide ? "PATCH" : "POST",
        `/api/v1/labels${wide ? `/${wide}` : ""}`,
        {
          as: workspace.admin,
          body: {
            name: "bug",
            replaceProjectLabels: true,
            ...(wide ? {} : { color: "#eb5757" }),
          },
        },
      ),
  };
}

const labels = (...values: string[]) => ({
  filter: [
    { field: "priority", operator: "is", values: ["1"] },
    { field: "label", operator: "isNot", values },
  ],
});

test.each(merges)(
  "%s a workspace label that takes in team labels changes the views of each team once",
  async (merge) => {
    const { lead, mia, eng, ops, label, old, wide, inOps, run } =
      await mergeable(merge);
    const other = await label("api", eng.id);
    const make = async (api: typeof mia, teamId: string, body: Body) => {
      const { id } = result(await api.create({ teamId, ...body }), 201);
      return result(await api.get(id));
    };
    const before = [
      await make(mia, eng.id, labels(old, other, ...(wide ? [wide] : []))),
      await make(lead, eng.id, { shared: true, ...labels(old) }),
      await make(lead, ops.id, labels("none", inOps)),
      await make(lead, eng.id, labels(other)),
    ] as const;
    const merged = await run();
    expect(merged.status, merged.text).toBeLessThan(300);
    const { id: to } = merged.body as { id: string };
    const after = [
      result(await mia.get(before[0].id)),
      result(await lead.get(before[1].id)),
      result(await lead.get(before[2].id)),
      result(await lead.get(before[3].id)),
    ];
    expect(after).toEqual([
      { ...before[0], ...labels(to, other), version: 2 },
      { ...before[1], ...labels(to), version: 2 },
      { ...before[2], ...labels("none", to), version: 2 },
      before[3],
    ]);
  },
  30_000,
);

test.each(
  merges.flatMap((merge) =>
    (["before", "after"] as const).map((order) => [merge, order] as const),
  ),
)(
  "while %s a workspace label takes in a team label, a save that comes %s it leaves no view with the old one",
  async (merge, order) => {
    const { workspace, mia, eng, old, run } = await mergeable(merge);
    const { id } = result(await mia.create({ teamId: eng.id }), 201);
    const stale = result(
      await mia.create({ teamId: eng.id, ...labels(old) }),
      201,
    );
    const gate = await heldTransaction(workspace);
    const save = () => mia.edit(id, labels(old));
    if (order === "before") {
      await gate.query("SELECT FROM saved_view WHERE id = $1 FOR UPDATE", [id]);
      const [saved, merged] = await runInLockOrder(workspace, gate, save, run);
      expect(result(saved).version).toBe(2);
      expect(merged.status, merged.text).toBeLessThan(300);
      const { id: to } = merged.body as { id: string };
      expect(result(await mia.get(id))).toMatchObject({
        ...labels(to),
        version: 3,
      });
    } else {
      await gate.query("SELECT FROM event_log_head FOR UPDATE");
      const [merged, saved] = await runInLockOrder(workspace, gate, run, save);
      expect(merged.status, merged.text).toBeLessThan(300);
      refused(saved, "validation");
      expect(result(await mia.get(id)).version).toBe(1);
    }
    for (const [match, slug] of [
      ['"1"', "precondition-failed"],
      [undefined, "validation"],
    ] as [string | undefined, ProblemSlug][])
      refused(
        await mia.edit(stale.id, { name: "Old", ...labels(old) }, match),
        slug,
      );
  },
  30_000,
);

test("personal displays merge across tabs, follow view access and disappear with the view", async () => {
  const { workspace, lead, mia, vera, eng, open } = await world();
  await open("public");
  const made = result(await lead.create({ teamId: eng.id, shared: true }), 201);
  const { id } = made;
  const board = { personalDisplay: { layout: "board", showTimeline: false } };
  const group = { personalDisplay: { taskGrouping: "priority" } };
  const reset = { personalDisplay: {} };
  const rows = async () =>
    (
      await workspace.pool.query(
        "SELECT preferences FROM view_display WHERE view_id = $1",
        [id],
      )
    ).rows;
  const hidden = async (reader: typeof mia) => {
    for (const read of [reader.get, (key: string) => reader.edit(key, reset)]) {
      const answer = async (key: string) => {
        const sent = await read(key);
        expect(sent.status).toBe(404);
        return sent.body;
      };
      expect(await answer(id)).toEqual(await answer(randomUUID()));
    }
  };
  const tabs = await Promise.all([mia.edit(id, board), mia.edit(id, group)]);
  for (const sent of tabs) expect(result(sent).version).toBe(made.version);
  expect(await rows()).toEqual([
    { preferences: { ...board.personalDisplay, taskGrouping: "priority" } },
  ]);
  expect(result(await vera.get(id)).personalDisplay).toEqual({});
  expect(result(await vera.edit(id, board))).toMatchObject(board);
  expect(result(await lead.get(id))).toMatchObject({ ...made, ...reset });
  const agent = await addAgent(workspace, "reader");
  await setMember(workspace, "ENG", agent.id, "member", lead.credentials);
  const bot = views(workspace, { as: await agentToken(workspace, agent) });
  expect((await bot.get(id)).body).not.toHaveProperty("personalDisplay");
  expect((await bot.edit(id, board)).status).toBe(403);
  result(
    await lead.edit(id, {
      display: { taskGrouping: "priority", fieldLabels: false },
    }),
  );
  expect(result(await mia.get(id))).toMatchObject({
    ...board,
    display: { fieldLabels: false },
  });
  expect(await rows()).toHaveLength(2);
  expect(result(await mia.get(id)).personalDisplay).toEqual({
    ...board.personalDisplay,
    ...group.personalDisplay,
  });
  result(await lead.edit(id, { shared: false }));
  await hidden(mia);
  result(await lead.edit(id, { shared: true }));
  await open("private");
  await hidden(vera);
  await act(
    workspace,
    mia.credentials,
    "DELETE",
    `/api/v1/teams/ENG/members/${mia.id}`,
  );
  await hidden(mia);
  await setMember(workspace, "ENG", mia.id, "member", lead.credentials);
  expect(result(await mia.get(id))).toMatchObject(board);
  result(await mia.edit(id, reset));
  expect(result(await mia.get(id)).personalDisplay).toEqual({});
  result(await mia.edit(id, board));
  result(await mia.edit(id, { display: made.display, filter: made.filter }));
  expect(result(await mia.get(id)).personalDisplay).toEqual({});
  expect(await rows()).toHaveLength(1);
  expect((await lead.remove(id)).status).toBe(204);
  await hidden(mia);
  expect(await rows()).toEqual([]);
}, 30_000);

test("a personal display stores layout and ordering whole and drops equivalent choices", async () => {
  const { lead, mia, eng } = await world();
  const display = { showTimeline: true, orderByTimeInStatus: true };
  const { id } = result(
    await lead.create({ teamId: eng.id, shared: true, display }),
    201,
  );
  const choices = {
    layout: "list",
    showTimeline: false,
    viewOrdering: "priority",
    orderByTimeInStatus: false,
    orderByRecentlyFinished: false,
  };
  const choose = async (personalDisplay: object) =>
    result(await mia.edit(id, { personalDisplay })).personalDisplay;
  expect(await choose(choices)).toEqual(choices);
  expect(await choose({ fieldLabels: false })).toEqual({
    ...choices,
    fieldLabels: false,
  });
  expect(
    await choose({
      ...choices,
      ...display,
      layout: "board",
      viewOrdering: "dateCreated",
    }),
  ).toEqual({ fieldLabels: false });
  expect(await choose({ fieldLabels: true })).toEqual({});
  expect(await choose({ orderManually: true })).toMatchObject({
    orderManually: true,
  });
  result(await lead.edit(id, { display: { orderManually: true } }));
  expect(await choose({ viewOrdering: "priority" })).toEqual({
    viewOrdering: "priority",
    orderByTimeInStatus: false,
    orderByRecentlyFinished: false,
    orderManually: false,
  });

  expect(
    SavedView.parse({
      ...result(await mia.get(id)),
      personalDisplay: { density: 1 },
    }).personalDisplay,
  ).toEqual({});
  expect((await mia.edit(id, { personalDisplay: { density: 1 } })).status).toBe(
    400,
  );
});

test("a personal display survives a matching team choice and another team change", async () => {
  const { lead, mia, eng } = await world();
  const { id } = result(
    await lead.create({ teamId: eng.id, shared: true }),
    201,
  );
  const personalDisplay = { taskGrouping: "priority" };
  result(await mia.edit(id, { personalDisplay }));
  result(await lead.edit(id, { display: personalDisplay }));
  result(await lead.edit(id, { display: { taskGrouping: "assignee" } }));
  expect(result(await mia.get(id)).personalDisplay).toEqual(personalDisplay);
  expect(result(await mia.edit(id, { name: "Bugs" })).personalDisplay).toEqual(
    personalDisplay,
  );
});

test("a personal display survives a filter save from an older page until the writer changes the display", async () => {
  const { lead, mia, eng } = await world();
  const { id, display } = result(
    await lead.create({ teamId: eng.id, shared: true }),
    201,
  );
  const personalDisplay = { fieldLabels: false };
  result(await mia.edit(id, { personalDisplay }));
  const filter = [{ field: "priority", operator: "is", values: ["2"] }];
  expect(
    result(await mia.edit(id, { filter, display })).personalDisplay,
  ).toEqual(personalDisplay);
  expect(
    result(await mia.edit(id, { display: { layout: "board" } }))
      .personalDisplay,
  ).toEqual({});
});

test.each(["the view", "the personal display"])(
  "a save of a view with own choices keeps a personal display saved at the same time when %s is first",
  async (winner) => {
    const { workspace, mia, vera, eng, open } = await world();
    await open("public");
    const { id } = result(
      await mia.create({ teamId: eng.id, shared: true }),
      201,
    );
    const choice = { taskGrouping: "priority" };
    const both = { display: choice, personalDisplay: choice };
    const body = { ...both, saveTogether: true };
    const before = result(await mia.edit(id, { personalDisplay: choice }));
    refused(await mia.edit(id, both), "forbidden");
    expect(result(await mia.get(id))).toEqual(before);
    refused(await vera.edit(id, body), "forbidden");
    const mine = { fieldLabels: false };
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM saved_view WHERE id = $1 FOR UPDATE", [id]);
    const save = () => mia.edit(id, body);
    const choose = () => mia.edit(id, { personalDisplay: mine });
    const sent = await runInLockOrder(
      workspace,
      gate,
      ...(winner === "the view"
        ? ([save, choose] as const)
        : ([choose, save] as const)),
    );
    for (const each of sent) result(each);
    const stored = result(await mia.get(id));
    expect(stored).toMatchObject({ display: choice, version: 2 });
    expect(stored.personalDisplay).toEqual(mine);
  },
);

test("a personal display survives equivalent defaults and hidden layout and ordering changes", async () => {
  const { lead, mia, eng } = await world();
  for (const [stored, sent] of [
    [{ showTimeline: false }, {}],
    [{}, { fieldParent: true }],
    [{ showTimeline: true }, { showTimeline: true, layout: "board" }],
    [
      { orderByTimeInStatus: true },
      { orderByTimeInStatus: true, viewOrdering: "dateCreated" },
    ],
    [
      { orderByRecentlyFinished: true },
      { orderByRecentlyFinished: true, orderByTimeInStatus: true },
    ],
  ]) {
    const { id, version } = result(
      await lead.create({ teamId: eng.id, shared: true, display: stored }),
      201,
    );
    const personalDisplay = { fieldLabels: false };
    result(await mia.edit(id, { personalDisplay }));
    expect(result(await mia.edit(id, { display: sent }))).toMatchObject({
      personalDisplay,
      version,
    });
    const filter = [{ field: "priority", operator: "is", values: ["1"] }];
    expect(result(await mia.edit(id, { filter, display: sent }))).toMatchObject(
      { personalDisplay, filter },
    );
  }
});

test("a reader can reverse the saved ordering or keep the usual direction when the shared view is reversed", async () => {
  const { lead, mia, eng } = await world();
  const { id } = result(
    await lead.create({
      teamId: eng.id,
      shared: true,
      display: { viewOrdering: "dateUpdated", orderReversed: true },
    }),
    201,
  );
  expect(
    result(await mia.edit(id, { personalDisplay: { orderReversed: false } })),
  ).toMatchObject({
    display: { viewOrdering: "dateUpdated", orderReversed: true },
    personalDisplay: { orderReversed: false },
  });
  expect(
    result(await lead.edit(id, { display: { viewOrdering: "dateUpdated" } }))
      .display,
  ).not.toHaveProperty("orderReversed");
  expect(
    result(await mia.edit(id, { personalDisplay: { orderReversed: true } }))
      .personalDisplay,
  ).toEqual({ orderReversed: true });
  expect(
    result(await mia.edit(id, { personalDisplay: { orderReversed: false } }))
      .personalDisplay,
  ).toEqual({});
}, 30_000);

test("a saved order keeps its direction when the shared view is reversed", async () => {
  const { lead, mia, eng } = await world();
  const { id } = result(
    await lead.create({ teamId: eng.id, shared: true }),
    201,
  );
  const personalDisplay = {
    viewOrdering: "dateCreated",
    orderReversed: false,
  };
  result(await mia.edit(id, { personalDisplay }));
  const display = { viewOrdering: "priority", orderReversed: true };
  result(await lead.edit(id, { display }));
  expect(result(await mia.get(id)).personalDisplay).toMatchObject(
    personalDisplay,
  );
});

test("a personal display keeps unrecognized choices when a different field changes", async () => {
  const { workspace, lead, mia, eng } = await world();
  const { id } = result(
    await lead.create({ teamId: eng.id, shared: true }),
    201,
  );
  result(await mia.edit(id, { personalDisplay: { fieldPriority: false } }));
  const unknown = {
    futureDensity: "dense",
    layout: "other",
    viewOrdering: "other",
  };
  await workspace.pool.query(
    "UPDATE view_display SET preferences = $1 WHERE view_id = $2",
    [unknown, id],
  );
  const personalDisplay = { fieldLabels: false };
  expect(
    result(await mia.edit(id, { personalDisplay })).personalDisplay,
  ).toEqual(personalDisplay);
  expect(
    (
      await workspace.pool.query(
        "SELECT preferences FROM view_display WHERE view_id = $1",
        [id],
      )
    ).rows,
  ).toEqual([{ preferences: { ...unknown, ...personalDisplay } }]);
});
