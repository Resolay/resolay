import { randomUUID } from "node:crypto";
import { Favorite, maxFavorites, SavedView } from "@resolay/schema";
import { sql } from "drizzle-orm";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { type Credentials, type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  agentToken,
  changeVisibility,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  holdQuery,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { act, newTask, person, refused } from "./task-fixtures.ts";

type Type = Favorite["type"];

function favorites({ app }: Workspace, as: Credentials) {
  const at = (id = "") => `/api/v1/favorites${id && `/${id}`}`;
  return {
    get: () => send(app, "GET", at(), { as }),
    add: (type: Type, id: string) =>
      send(app, "POST", at(), { as, body: { type, id } }),
    move: (id: string, to: { before: string } | { after: string }) =>
      send(app, "PATCH", at(id), { as, body: to }),
    remove: (id: string) => send(app, "DELETE", at(id), { as }),
  };
}

function listed(sent: Sent): Favorite[] {
  expect(sent.status, sent.text).toBe(200);
  return z.object({ data: z.array(Favorite) }).parse(sent.body).data;
}

function one(sent: Sent, status = 201): Favorite {
  expect(sent.status, sent.text).toBe(status);
  return Favorite.parse(sent.body);
}

const names = async (list: { get: () => Promise<Sent> }) =>
  listed(await list.get()).map(({ name }) => name);

async function world() {
  const workspace = await setUpWorkspace();
  const lead = await person(workspace, "lead");
  const mia = await person(workspace, "mia");
  const eng = await createProject(workspace, lead.credentials, "ENG");
  await setMember(workspace, "ENG", mia.id, "member", lead.credentials);
  const view = async (as: Credentials, name: string, shared = true) => {
    const body = { name, teamId: eng.id, shared };
    const sent = await send(workspace.app, "POST", "/api/v1/views", {
      as,
      body,
    });
    expect(sent.status, sent.text).toBe(201);
    return SavedView.parse(sent.body).id;
  };
  const outcome = async (name: string) => {
    const sent = await send(workspace.app, "POST", "/api/v1/outcomes", {
      as: lead.credentials,
      body: { name, leadTeamId: eng.id },
    });
    expect(sent.status, sent.text).toBe(201);
    return (sent.body as { id: string }).id;
  };
  return {
    workspace,
    lead: { ...lead, ...favorites(workspace, lead.credentials) },
    mia: { ...mia, ...favorites(workspace, mia.credentials) },
    eng,
    view,
    outcome,
    task: (title: string) =>
      newTask(workspace, lead.credentials, { projectId: eng.id, title }),
    act: (method: string, path: string, body?: unknown) =>
      act(workspace, lead.credentials, method, `/api/v1/${path}`, body),
  };
}

async function heldAccount({
  workspace,
  mia,
}: Awaited<ReturnType<typeof world>>) {
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM app_user WHERE actor_id = $1 FOR UPDATE", [
    mia.id,
  ]);
  return gate;
}

async function fill(
  { workspace, mia, eng }: Awaited<ReturnType<typeof world>>,
  count: number,
) {
  await workspace.pool.query(
    `WITH made AS (
       INSERT INTO saved_view (project_id, owner_id, name, shared, view_type, filter, display, time_zone, updated_by)
       SELECT $1, $2, 'View ' || n, false, 'allTasks', '[]', '{}', 'UTC', $2 FROM generate_series(1, $3::int) n
       RETURNING id
     ) INSERT INTO favorite (user_id, view_id, position) SELECT $2, id, row_number() OVER () FROM made`,
    [eng.id, mia.id, count],
  );
}

test("each type is added at the end and answered with its present name, page, status and archive time", async () => {
  const { mia, lead, eng, view, outcome, task, act, workspace } = await world();
  const bug = await task("Bug");
  const { rows: statuses } = await workspace.pool.query<{
    id: string;
    type: string;
    color: string;
  }>("SELECT id, type, color FROM status WHERE project_id = $1", [eng.id]);
  const shown = (
    matches: (status: { id: string; type: string }) => boolean,
  ) => {
    const { type, color } = statuses.find(matches) ?? {};
    return { type, color };
  };
  const views = await view(lead.credentials, "Bugs");
  const goal = await outcome("Launch");
  expect(await names(mia)).toEqual([]);
  const added = [
    one(await mia.add("task", bug.id)),
    one(await mia.add("view", views)),
    one(await mia.add("team", eng.id)),
    one(await mia.add("outcome", goal)),
  ];
  const plain = { status: null, archivedAt: null };
  expect(added).toMatchObject([
    {
      type: "task",
      targetId: bug.id,
      name: "Bug",
      path: `/tasks/${bug.identifier}`,
      status: shown(({ id }) => id === bug.statusId),
      archivedAt: null,
    },
    {
      ...plain,
      type: "view",
      targetId: views,
      name: "Bugs",
      path: `/teams/ENG/views/${views}`,
    },
    {
      ...plain,
      type: "team",
      targetId: eng.id,
      name: "ENG project",
      path: "/teams/ENG",
    },
    {
      ...plain,
      type: "outcome",
      targetId: goal,
      name: "Launch",
      path: `/project/${goal}`,
    },
  ]);
  expect(listed(await mia.get())).toEqual(added);
  expect(await names(lead)).toEqual([]);

  const started = statuses.find(({ type }) => type === "started");
  await act("PATCH", `tasks/${bug.id}`, {
    title: "Crash",
    statusId: started?.id,
  });
  await act("PATCH", `views/${views}`, { name: "Crashes" });
  await act("PATCH", "teams/ENG", { name: "Engine", key: "ENGINE" });
  await act("PATCH", `outcomes/${goal}`, { name: "Lift-off" });
  await act("POST", `tasks/${bug.id}/archive`);
  await act("POST", `outcomes/${goal}/archive`);
  const now = listed(await mia.get());
  expect(now[0]?.status).toEqual(shown(({ type }) => type === "started"));
  expect(now.map(({ name, path }) => [name, path])).toEqual([
    ["Crash", "/tasks/ENGINE-1"],
    ["Crashes", `/teams/ENGINE/views/${views}`],
    ["Engine", "/teams/ENGINE"],
    ["Lift-off", `/project/${goal}`],
  ]);
  expect(now.map(({ archivedAt }) => archivedAt !== null)).toEqual([
    true,
    false,
    false,
    true,
  ]);
});

test("the same thing twice stays one favorite, also when both requests arrive at the same time", async () => {
  const context = await world();
  const { workspace, mia, eng, task } = context;
  const first = one(await mia.add("team", eng.id));
  expect(one(await mia.add("team", eng.id.toUpperCase()), 200)).toEqual(first);

  const { id } = await task("Bug");
  const [earlier, later] = await runInLockOrder(
    workspace,
    await heldAccount(context),
    () => mia.add("task", id),
    () => mia.add("task", id),
  );
  const made = [earlier, later].sort((a, b) => b.status - a.status);
  expect(one(made[1] as Sent, 200)).toEqual(one(made[0] as Sent, 201));
  expect(await names(mia)).toEqual(["ENG project", "Bug"]);
});

test("the 51st favorite is refused, also when the 50th and 51st arrive at the same time, and one that is there already is not", async () => {
  const context = await world();
  const { workspace, mia, eng, task } = context;
  await fill(context, maxFavorites - 1);
  const { id } = await task("Bug");
  const answers = await runInLockOrder(
    workspace,
    await heldAccount(context),
    () => mia.add("task", id),
    () => mia.add("team", eng.id),
  );
  expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
  const isLast = answers[0].status === 201;
  const refusedOne = answers[isLast ? 1 : 0] as Sent;
  expect(refused(refusedOne, "too-many-favorites").title).toBe(
    "A person has at most 50 favorites. Remove one first.",
  );
  const list = listed(await mia.get());
  expect(list).toHaveLength(maxFavorites);
  const last = list.at(-1) as Favorite;
  one(await mia.add(last.type, last.targetId), 200);

  expect((await mia.remove(last.id)).status).toBe(204);
  one(await (isLast ? mia.add("team", eng.id) : mia.add("task", id)));
});

test("what the person cannot read is missing without a hint, does not count, and comes back in its place", async () => {
  const context = await world();
  const { workspace, mia, lead, eng, view, outcome, task, act } = context;
  const own = await createProject(workspace, mia.credentials, "OWN");
  const { id } = await task("Bug");
  const kept = one(await mia.add("team", own.id));
  const hidden = [
    one(await mia.add("team", eng.id)),
    one(await mia.add("view", await view(lead.credentials, "Bugs"))),
    one(await mia.add("outcome", await outcome("Launch"))),
    one(await mia.add("task", id)),
  ];
  const before = listed(await mia.get());

  await act("DELETE", `teams/ENG/members/${mia.id}`);
  const answer = await mia.get();
  expect(answer.body).toEqual({ data: [kept] });
  const [team] = hidden as [Favorite];
  const unknown = refused(await mia.add("team", randomUUID()), "not-found");
  expect(refused(await mia.add("team", eng.id), "not-found")).toEqual(unknown);
  expect(refused(await mia.add("task", id), "not-found")).toEqual(unknown);
  refused(await mia.move(team.id, { before: kept.id }), "not-found");
  refused(await mia.move(kept.id, { after: team.id }), "not-found");

  await setMember(workspace, "ENG", mia.id, "member", lead.credentials);
  expect(listed(await mia.get())).toEqual(before);

  await act("DELETE", `teams/ENG/members/${mia.id}`);
  await changeVisibility(workspace, lead.credentials, "ENG", "public");
  expect(listed(await mia.get())).toEqual(before);
});

test("only favorites that the person can read count when one is added, and lost ones that return can bring the list above 50", async () => {
  const context = await world();
  const { workspace, mia, lead, act } = context;
  await fill(context, maxFavorites);
  const own = await createProject(workspace, mia.credentials, "OWN");
  refused(await mia.add("team", own.id), "too-many-favorites");
  await act("DELETE", `teams/ENG/members/${mia.id}`);
  await fill(context, 200);
  one(await mia.add("team", own.id));
  expect(await names(mia)).toEqual(["OWN project"]);

  await setMember(workspace, "ENG", mia.id, "member", lead.credentials);
  expect(await names(mia)).toHaveLength(251);
  one(await mia.add("team", own.id), 200);
  const next = await createProject(workspace, mia.credentials, "NEXT");
  refused(await mia.add("team", next.id), "too-many-favorites");
});

test("a removal waits for an addition or a move at the same time, and the later request sees what the earlier one left", async () => {
  const context = await world();
  const { workspace, mia, lead, view } = context;
  const views: string[] = [];
  for (const name of ["A", "B", "C"])
    views.push(await view(lead.credentials, name));
  const [first, , last] = views as [string, string, string];
  const add = async (id: string) => one(await mia.add("view", id)).id;
  const inOrder = async (...requests: (() => Promise<Sent>)[]) => {
    const [one, two] = requests as [() => Promise<Sent>, () => Promise<Sent>];
    const gate = await heldAccount(context);
    const answers = await runInLockOrder(workspace, gate, one, two);
    return answers.map(({ status }) => status);
  };
  let a: string = await add(first);
  await add(views[1] as string);
  const c = await add(last);

  expect(
    await inOrder(
      () => mia.add("view", first),
      () => mia.remove(a),
    ),
  ).toEqual([200, 204]);
  expect(await names(mia)).toEqual(["B", "C"]);
  a = await add(first);
  expect(
    await inOrder(
      () => mia.remove(a),
      () => mia.add("view", first),
    ),
  ).toEqual([204, 201]);
  a = listed(await mia.get()).at(-1)?.id ?? "";
  expect(
    await inOrder(
      () => mia.move(c, { after: a }),
      () => mia.remove(a),
    ),
  ).toEqual([200, 204]);
  expect(await names(mia)).toEqual(["B", "C"]);
  a = await add(first);
  expect(
    await inOrder(
      () => mia.remove(a),
      () => mia.move(c, { after: a }),
    ),
  ).toEqual([204, 404]);
  expect(await names(mia)).toEqual(["B", "C"]);
}, 30_000);

test("a person who is suspended while the list is being read is refused and sees no later name", async () => {
  const { workspace, mia, eng, act } = await world();
  one(await mia.add("team", eng.id));
  const reading = holdQuery(
    workspace,
    (text) => text.includes("repeatable read"),
    pg.Client.prototype,
  );
  const answer = mia.get();
  await reading.queried;
  const suspended = await send(
    workspace.app,
    "PATCH",
    `/api/v1/users/${mia.id}`,
    { as: workspace.admin, body: { deactivated: true } },
  );
  expect(suspended.status, suspended.text).toBe(200);
  await act("PATCH", "teams/ENG", { name: "Later" });
  reading.resume();
  refused(await answer, "unauthenticated");
});

test("a personal view of somebody else cannot be added, and one that becomes personal is missing until it is shared again", async () => {
  const { mia, lead, view, act, workspace } = await world();
  const secret = await view(lead.credentials, "Secret", false);
  refused(await mia.add("view", secret), "not-found");
  refused(
    await favorites(workspace, workspace.admin).add("view", secret),
    "not-found",
  );
  one(await lead.add("view", secret));
  await act("PATCH", `views/${secret}`, { shared: true });
  one(await mia.add("view", secret));
  await act("PATCH", `views/${secret}`, { shared: false });
  expect(await names(mia)).toEqual([]);
  expect(await names(lead)).toEqual(["Secret"]);
  await act("PATCH", `views/${secret}`, { shared: true });
  expect(await names(mia)).toEqual(["Secret"]);
});

test("a deleted view, project, task and team take their favorites with them", async () => {
  const { workspace, mia, lead, view, outcome, task, act } = await world();
  const own = await createProject(workspace, mia.credentials, "OWN");
  const bugs = await view(lead.credentials, "Bugs");
  const goal = await outcome("Launch");
  const { id } = await task("Bug");
  one(await mia.add("view", bugs));
  one(await mia.add("outcome", goal));
  one(await mia.add("task", id));
  one(await mia.add("team", own.id));
  const { pool } = workspace;
  const rows = async () => (await pool.query("SELECT FROM favorite")).rowCount;

  await act("DELETE", `views/${bugs}`);
  expect(await names(mia)).toEqual(["Launch", "Bug", "OWN project"]);
  expect(await rows()).toBe(3);
  await pool.query(
    `BEGIN; DELETE FROM outcome WHERE id = '${goal}'; DELETE FROM outcome_team WHERE outcome_id = '${goal}'; COMMIT`,
  );
  expect(await names(mia)).toEqual(["Bug", "OWN project"]);
  await pool.query("DELETE FROM task_change");
  await pool.query("DELETE FROM task WHERE id = $1", [id]);
  expect(await names(mia)).toEqual(["OWN project"]);
  for (const table of ["project_member", "status"])
    await pool.query(`DELETE FROM ${table} WHERE project_id = $1`, [own.id]);
  await pool.query("DELETE FROM project WHERE id = $1", [own.id]);
  expect(await names(mia)).toEqual([]);
  expect(await rows()).toBe(0);
});

test("a view deleted while it is being added is not found", async () => {
  const { workspace, mia, lead, view } = await world();
  const bugs = await view(lead.credentials, "Bugs");
  const sent = await requestDuringChange(workspace, {
    lock: (tx) => tx.execute(sql`DELETE FROM saved_view WHERE id = ${bugs}`),
    request: () => mia.add("view", bugs),
  });
  refused(sent, "not-found");
  expect(await names(mia)).toEqual([]);
});

test("a person without a team keeps public teams and nothing of private ones", async () => {
  const { workspace, lead, eng, task } = await world();
  const vera = await person(workspace, "vera");
  const list = favorites(workspace, vera.credentials);
  expect(await names(list)).toEqual([]);
  refused(await list.add("team", eng.id), "not-found");
  await changeVisibility(workspace, lead.credentials, "ENG", "public");
  one(await list.add("team", eng.id));
  one(await list.add("task", (await task("Bug")).id));
  expect(await names(list)).toEqual(["ENG project", "Bug"]);
});

test("agents are refused, a key needs read to list and tasks:write to change, and other people's favorites stay out of reach", async () => {
  const { workspace, mia, lead, eng, act } = await world();
  const mine = one(await mia.add("team", eng.id));
  const bot = await addAgent(workspace, "bot");
  await setMember(workspace, "ENG", bot.id, "member", lead.credentials);
  const every = (list: ReturnType<typeof favorites>) => [
    list.get,
    () => list.add("team", eng.id),
    () => list.move(mine.id, { before: mine.id }),
    () => list.remove(mine.id),
  ];
  for (const call of every(
    favorites(workspace, await agentToken(workspace, bot)),
  ))
    refused(await call(), "humans-only");
  for (const call of every(favorites(workspace, { kind: "anonymous" })))
    refused(await call(), "unauthenticated");

  const key = async (...scopes: string[]) =>
    every(
      favorites(
        workspace,
        await personalToken(workspace, mia.credentials, scopes),
      ),
    );
  const [read, ...changes] = await key("read");
  expect(listed((await read?.()) as Sent)).toEqual([mine]);
  for (const call of changes) refused(await call(), "forbidden");
  const [reads, adds] = await key("comments:write");
  refused((await reads?.()) as Sent, "forbidden");
  refused((await adds?.()) as Sent, "forbidden");

  const theirs = one(await lead.add("team", eng.id));
  refused(await mia.move(mine.id, { after: theirs.id }), "not-found");
  refused(await mia.move(theirs.id, { after: mine.id }), "not-found");
  expect((await mia.remove(theirs.id)).status).toBe(204);
  expect(listed(await lead.get())).toEqual([theirs]);
  await act("DELETE", `teams/ENG/members/${mia.id}`);
  const [, , , removes] = await key("tasks:write");
  expect((await removes?.())?.status).toBe(204);
  await setMember(workspace, "ENG", mia.id, "member", lead.credentials);
  expect(await names(mia)).toEqual([]);
});

test("a favorite moves next to another one, and hidden ones stay where they are", async () => {
  const { workspace, mia, lead, view, act } = await world();
  const ids: string[] = [];
  for (const name of ["A", "B", "C", "D"])
    ids.push(await view(lead.credentials, name));
  const made: Favorite[] = [];
  for (const id of ids) made.push(one(await mia.add("view", id)));
  const [a, b, c, d] = made as [Favorite, Favorite, Favorite, Favorite];
  expect(one(await mia.move(c.id, { before: a.id }), 200)).toEqual(c);
  expect(await names(mia)).toEqual(["C", "A", "B", "D"]);
  one(await mia.move(c.id, { after: b.id }), 200);
  expect(await names(mia)).toEqual(["A", "B", "C", "D"]);
  one(await mia.move(b.id, { after: b.id }), 200);
  expect(await names(mia)).toEqual(["A", "B", "C", "D"]);
  await act("PATCH", `views/${ids[1]}`, { shared: false });
  one(await mia.move(d.id, { before: c.id }), 200);
  expect(await names(mia)).toEqual(["A", "D", "C"]);
  await act("PATCH", `views/${ids[1]}`, { shared: true });
  expect(await names(mia)).toEqual(["A", "B", "D", "C"]);
  for (const to of [{}, { before: a.id, after: b.id }, { after: "x" }])
    refused(await mia.move(d.id, to as never), "validation");
  const { rows } = await workspace.pool.query(
    "SELECT seq FROM event WHERE type LIKE '%favorite%'",
  );
  expect(rows).toEqual([]);
});

test("two moves at the same time both take effect, one after the other", async () => {
  const context = await world();
  const { workspace, mia, lead, view } = context;
  const made: Favorite[] = [];
  for (const name of ["A", "B", "C", "D"])
    made.push(one(await mia.add("view", await view(lead.credentials, name))));
  const [a, b, c, d] = made as [Favorite, Favorite, Favorite, Favorite];
  const answers = await runInLockOrder(
    workspace,
    await heldAccount(context),
    () => mia.move(d.id, { before: a.id }),
    () => mia.move(b.id, { after: c.id }),
  );
  expect(answers.map(({ status }) => status)).toEqual([200, 200]);
  expect(await names(mia)).toEqual(["D", "A", "C", "B"]);
});

test("the list takes as many queries with 50 favorites as with none", async () => {
  const context = await world();
  using queries = vi.spyOn(pg.Client.prototype, "query");
  const asked = async () => {
    queries.mockClear();
    await context.mia.get();
    return queries.mock.calls.map(([config]) =>
      typeof config === "string"
        ? config
        : (config as unknown as { text: string }).text,
    );
  };
  const empty = await asked();
  await fill(context, maxFavorites);
  expect(await asked()).toEqual(empty);
  expect(empty.filter((text) => text.includes("FROM favorite"))).toHaveLength(
    1,
  );
});

test.each(["add", "move", "remove"])(
  "a favorite can %s while unrelated task moves hold the graph",
  async (operation) => {
    const { workspace, mia, task, eng } = await world();
    const item = await task("Work");
    const first = one(await mia.add("team", eng.id));
    const saved =
      operation === "add" ? null : one(await mia.add("task", item.id));
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT pg_advisory_xact_lock(1, 0)");
    await gate.query("SELECT FROM task WHERE id = $1 FOR UPDATE", [item.id]);
    const pending = !saved
      ? mia.add("task", item.id)
      : operation === "move"
        ? mia.move(saved.id, { before: first.id })
        : mia.remove(saved.id);
    settledBeforeTeardown(pending);
    await untilWaitingOnALock(workspace, {
      waiters: [pending],
      blockedBy: gate.pid,
    });
    const { rows } = await workspace.pool.query(
      "SELECT wait_event FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
      [gate.pid],
    );
    expect(rows).toEqual([{ wait_event: "transactionid" }]);
    await gate.end("COMMIT");
    expect((await pending).status).toBe(
      !saved ? 201 : operation === "move" ? 200 : 204,
    );
  },
  30000,
);

test("removing a task favorite waits for deletion of the team the task moved to", async () => {
  const { workspace, mia, lead, task, act } = await world();
  const item = await task("Work");
  const saved = one(await mia.add("task", item.id));
  const target = await createProject(workspace, lead.credentials, "DST");
  await setMember(workspace, target.key, mia.id, "member", lead.credentials);
  const reading = holdQuery(
    workspace,
    (text) => text.startsWith("SELECT FROM task WHERE id IN"),
    pg.Client.prototype,
  );
  const pending = mia.remove(saved.id);
  settledBeforeTeardown(pending);
  await reading.queried;
  await act("PATCH", `tasks/${item.id}`, { teamId: target.id });
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM project WHERE id = $1 FOR UPDATE", [target.id]);
  await gate.query(
    "UPDATE project SET deleted_at = now(), deletion_deadline = now() + interval '720 hours' WHERE id = $1",
    [target.id],
  );
  reading.resume();
  await untilWaitingOnALock(workspace, {
    waiters: [pending],
    blockedBy: gate.pid,
  });
  await gate.end("COMMIT");
  refused(await pending, "not-found");
  expect((await workspace.pool.query("SELECT id FROM favorite")).rows).toEqual([
    { id: saved.id },
  ]);
}, 30000);
