import { randomUUID } from "node:crypto";
import { RequiredWorkPage } from "@resolay/schema";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { type Credentials, send } from "./client.ts";
import { changeVisibility, createProject, setMember } from "./fixtures.ts";
import { holdQuery } from "./held-locks.ts";
import { initiativeOf, planningWorld } from "./initiative-fixtures.ts";
import { result } from "./outcome-fixtures.ts";
import {
  act,
  newTask,
  patchTask,
  person,
  refused,
  statusIdOf,
  taskAction,
  written,
} from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 20_000 });

async function pilot() {
  const w = await planningWorld();
  const { workspace, mia, lou } = w;
  const { pool } = workspace;
  const joinHid = (id: string) =>
    setMember(workspace, "HID", id, "member", lou);
  for (const id of [w.miaId, w.coderId]) await joinHid(id);
  const docs = result(
    await w.projects.create({ name: "Manual", leadTeamId: w.hid.id }),
    201,
  ).id;
  const add = async (title: string, teamId: string, outcomeId: string) =>
    (await newTask(workspace, lou, { title, teamId, outcomeId })).id;
  const { sign: a, mail: b } = w.tasks;
  const c = await add("Write guide", w.hid.id, docs);
  const { id } = initiativeOf(
    await w.create(mia, await w.setTag(mia), "pilot"),
    201,
  );
  const linkTo = (outcomeId: string, linked = true) =>
    pool.query(
      `insert into initiative_outcome(initiative_id, outcome_id, linked) values ($1, $2, $3)
       on conflict (initiative_id, outcome_id) do update set linked = excluded.linked`,
      [id, outcomeId, linked],
    );
  const require = (taskId: string, origin = "added") =>
    pool.query(
      `insert into required_task(initiative_id, task_id, origin, last_team_id, last_outcome_id)
       select $1, id, $3, project_id, outcome_id from task where id = $2`,
      [id, taskId, origin],
    );
  const include = (included: boolean, ...taskIds: string[]) =>
    pool.query(
      "update required_task set included = $1, version = version + 1 where task_id = any($2)",
      [included, taskIds],
    );
  const setStatus = async (
    taskId: string,
    key: string,
    type: "completed" | "started" | "canceled",
  ) => {
    const statusId = await statusIdOf(workspace, key, type, lou);
    written(await patchTask(workspace, lou, taskId, { statusId }));
  };
  const leave = (key: string, ...actorIds: string[]) =>
    Promise.all(
      actorIds.map((actorId) =>
        act(
          workspace,
          key === "ENG" ? workspace.admin : lou,
          "DELETE",
          `/api/v1/teams/${key}/members/${actorId}`,
        ),
      ),
    );
  const get = (as: Credentials, query = "", of: string = id, headers = {}) =>
    send(workspace.app, "GET", `/api/v1/initiatives/${of}/tasks${query}`, {
      as,
      headers,
    });
  const page = async (as: Credentials, query = "") => {
    const sent = await get(as, query);
    expect(sent.status, sent.text).toBe(200);
    const body = RequiredWorkPage.parse(sent.body);
    expect(sent.body).toEqual(body);
    return { ...body, ids: body.data.map((task) => task.id) };
  };
  const left = async (as: Credentials) => {
    const [all, ...lists] = await Promise.all([
      page(as),
      ...["remaining", "needsReview", "canceled"].map((bucket) =>
        page(as, `?bucket=${bucket}`),
      ),
    ]);
    const ids = lists.map((list) => list.ids.toReversed());
    return [all.counts.required, ...ids, all.completion];
  };
  await linkTo(docs);
  await require(c, "initial");
  await setStatus(a, "ENG", "completed");
  await setStatus(b, "ENG", "started");
  return {
    ...{ ...w, pool, id, docs, a, b, c, add, linkTo, require },
    ...{ include, setStatus, joinHid, leave, get, page, left },
  };
}

test("the counts and the tasks behind them follow every change, equally for a person and an agent", async () => {
  const w = await pilot();
  const { workspace, lou, mia, coder, a, b, c } = w;
  const expectLeft = async (...expected: unknown[]) => {
    for (const as of [mia, coder]) expect(await w.left(as)).toEqual(expected);
  };
  await expectLeft(3, [b, c], [], [], 1 / 3);
  const d = await w.add("Fix login", w.eng.id, w.home);
  await expectLeft(3, [b, c], [], [], 1 / 3);
  await w.require(d);
  await expectLeft(4, [b, c, d], [], [], 1 / 4);
  await w.include(false, c);
  await w.setStatus(b, "ENG", "canceled");
  await expectLeft(3, [d], [], [b], 1 / 2);
  expect(await w.page(mia)).toMatchObject({
    notice: "Only work visible to you is counted.",
    counts: {
      ...{ initial: 3, added: 1, excluded: 1, required: 3, eligible: 3 },
      ...{ needsReview: 0, completed: 1, remaining: 1, canceled: 1 },
    },
  });
  for (const id of [a, b, d]) await taskAction(workspace, lou, id, "archive");
  await expectLeft(3, [], [d], [b], 1);
  const review = await w.page(mia, "?bucket=needsReview");
  expect(review.data[0]?.reviewReasons).toEqual(["archivedUnfinished"]);
  await w.include(false, d);
  await taskAction(workspace, lou, d, "restore");
  await expectLeft(2, [], [], [b], 1);
  await w.include(true, c, d);
  await expectLeft(4, [c, d], [], [b], 1 / 3);
  await w.leave("HID", w.miaId, w.coderId);
  await expectLeft(3, [d], [], [b], 1 / 2);
  await w.setStatus(d, "ENG", "canceled");
  await w.include(false, a);
  await expectLeft(2, [], [], [b, d], null);
  await w.include(false, b, d);
  await expectLeft(0, [], [], [], null);
  await w.projects.archive(w.home);
  await w.pool.query("update initiative set withdrawn = true");
  expect((await w.page(mia)).counts).toMatchObject({ initial: 2, excluded: 3 });
});

test("a task outside the scope needs review and shows only to readers of its last place in scope", async () => {
  const w = await pilot();
  const { workspace, lou, mia, coder, b, c } = w;
  const away = await createProject(workspace, lou, "AWAY");
  for (const id of [w.miaId, w.coderId])
    await setMember(workspace, "AWAY", id, "member", lou);
  const move = async (body: object) =>
    written(await patchTask(workspace, lou, b, { ...body }));
  await move({ projectId: w.hid.id });
  expect(await w.left(mia)).toEqual([3, [b, c], [], [], 1 / 3]);
  await move({ projectId: away.id, outcomeId: null });
  const outside = [3, [c], [b], [], 1 / 2];
  expect(await w.left(mia)).toEqual(outside);
  expect((await w.page(mia, "?bucket=needsReview")).data[0]).toMatchObject({
    ...{ identifier: "AWAY-1", teamId: away.id, outcomeId: null },
    reviewReasons: ["outsideScope"],
  });
  expect((await w.page(mia, `?teamId=${away.id}`)).ids).toEqual([b]);
  expect((await w.page(mia, `?outcomeId=${w.home}`)).ids).toEqual([w.a]);

  await w.leave("HID", w.coderId);
  const without = [1, [], [], [], 1];
  expect(await w.left(coder)).toEqual(without);
  await w.include(false, b);
  expect((await w.page(coder)).counts.excluded).toBe(0);
  expect((await w.page(mia)).counts.excluded).toBe(1);
  await w.include(true, b);
  await w.joinHid(w.coderId);
  await w.leave("AWAY", w.coderId);
  expect(await w.left(coder)).toEqual([2, [c], [], [], 1 / 2]);

  await w.linkTo(w.docs, false);
  expect(await w.left(mia)).toEqual([3, [], [b, c], [], 1]);
  await w.pool.query(
    "update required_task set last_team_id = null, last_outcome_id = null where task_id = $1",
    [b],
  );
  expect(await w.left(mia)).toEqual([2, [], [c], [], 1]);
  await move({ projectId: w.eng.id, outcomeId: w.home });
  await w.leave("HID", w.miaId);
  expect(await w.left(mia)).toEqual([2, [b], [], [], 1 / 2]);
});

test("hidden work changes no byte of any page", async () => {
  const w = await pilot();
  const { workspace, lou, mia, coder, c } = w;
  await w.leave("HID", w.miaId, w.coderId);
  const answers = async (as: Credentials) => {
    const texts = await Promise.all(
      ["excluded", "needsReview", "remaining"].map(
        async (bucket) => (await w.get(as, `?bucket=${bucket}`)).text,
      ),
    );
    for (let cursor: string | null = ""; cursor !== null; ) {
      const sent = await w.get(as, `?limit=1${cursor && `&cursor=${cursor}`}`);
      texts.push(sent.text);
      cursor = RequiredWorkPage.parse(sent.body).nextCursor;
    }
    return texts;
  };
  const both = () => Promise.all([answers(mia), answers(coder)]);
  const [before, agentBefore] = await both();
  expect(agentBefore).toEqual(before);
  const older = w.tasks.hidden;
  const newer = await w.add("Hidden too", w.hid.id, w.home);
  for (const change of [
    () => w.require(older, "initial"),
    () => w.require(newer),
    () => w.setStatus(newer, "HID", "completed"),
    () => w.linkTo(w.docs, false),
    () => w.include(false, c),
    () => taskAction(workspace, lou, older, "archive"),
    () =>
      patchTask(workspace, lou, newer, {
        projectId: w.eng.id,
        outcomeId: null,
      }),
  ]) {
    const shown = (await w.get(lou)).text;
    await change();
    expect((await w.get(lou)).text).not.toBe(shown);
    expect(await both()).toEqual([before, before]);
  }
});

test("unknown, hidden and foreign IDs and filters get one 404", async () => {
  const w = await pilot();
  const { mia, docs } = w;
  await w.linkTo(docs, false);
  await w.leave("HID", w.miaId);
  const unlinked = result(
    await w.projects.create({ name: "Other", leadTeamId: w.eng.id }),
    201,
  ).id;
  const hiddenPlan = randomUUID();
  await w.pool.query(
    `with plan as (
       insert into initiative(id, home_outcome_id, name, goal, owner_id, owner_kind, target_on)
       values ($1, $2, 'Hidden', 'Hidden', $3, 'human', current_date) returning id
     ) insert into initiative_outcome(initiative_id, outcome_id) select id, $2 from plan`,
    [hiddenPlan, docs, w.louId],
  );
  const sent = [
    ...[randomUUID(), hiddenPlan, w.home, w.a].map((of) => w.get(mia, "", of)),
    ...[randomUUID(), w.hid.id].map((id) => w.get(mia, `?teamId=${id}`)),
    ...[randomUUID(), docs, unlinked].map((id) =>
      w.get(mia, `?outcomeId=${id}`),
    ),
  ];
  const answers = (await Promise.all(sent)).map((answer) => {
    refused(answer, "not-found");
    return answer.text;
  });
  expect(new Set(answers).size).toBe(1);
  const upper = `?teamId=${w.eng.id.toUpperCase()}&outcomeId=${w.home.toUpperCase()}`;
  expect((await w.page(mia, upper)).ids).toEqual([w.b, w.a]);
  for (const query of ["?cursor=x", "?limit=201", "?bucket=done"])
    refused(await w.get(mia, query), "validation");
  await w.leave("ENG", w.miaId);
  refused(await w.get(mia), "not-found");
});

test("a person outside a public team reads its work, and not through MCP", async () => {
  const w = await pilot();
  const zoe = (await person(w.workspace, "zoe")).credentials;
  refused(await w.get(zoe), "not-found");
  await changeVisibility(w.workspace, w.workspace.admin, "ENG", "public");
  expect(await w.left(zoe)).toEqual([2, [w.b], [], [], 1 / 2]);
  const mcp = { "Resolay-Client": "mcp" };
  refused(await w.get(zoe, "", w.id, mcp), "not-found");
});

test("counts and rows are of one moment while moves commit", async () => {
  const w = await pilot();
  const before = await w.get(w.mia);
  const reading = holdQuery(
    w.workspace,
    (sql) => sql.includes('from "required_task"'),
    pg.Client.prototype,
  );
  const held = w.get(w.mia);
  await reading.queried;
  await w.setStatus(w.b, "ENG", "completed");
  written(await patchTask(w.workspace, w.lou, w.c, { outcomeId: null }));
  await w.linkTo(w.docs, false);
  reading.resume();
  expect((await held).text).toBe(before.text);
  expect(await w.left(w.mia)).toEqual([3, [], [w.c], [], 1]);
});
