import { randomUUID } from "node:crypto";
import {
  InitiativeList,
  InitiativeOutcome,
  InitiativeOutcomeList,
  InitiativeTask,
  RequiredWorkPage,
  replayNotice,
  TeamDeletionPreview,
} from "@resolay/schema";
import { expect, test, vi } from "vitest";
import { type Credentials, listen, type Sent, send } from "./client.ts";
import {
  addAgentCreatedBy,
  agentToken,
  createProject,
  personalToken,
  setMember,
} from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import { initiativeOf, planningWorld } from "./initiative-fixtures.ts";
import { result } from "./outcome-fixtures.ts";
import { clientsOf, resourceAnswer, toolAnswer } from "./planning-clients.ts";
import {
  newTask,
  patchTask,
  person,
  refused,
  written,
} from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 20_000 });

function linkOf(sent: Sent) {
  expect(sent.status, sent.text).toBe(200);
  const item = InitiativeOutcome.parse(sent.body);
  expect(sent.body).toEqual(item);
  expect(sent.headers.get("ETag")).toBe(item.etag);
  return item;
}

async function linkedWorld() {
  const w = await planningWorld();
  const { app, pool } = w.workspace;
  const project = async (name: string, leadTeamId: string) =>
    result(await w.projects.create({ name, leadTeamId, teamIds: [] }), 201).id;
  const secret = await project("Secret", w.hid.id);
  const { id } = initiativeOf(
    await w.create(w.mia, await w.setTag(w.mia), "plan", {
      taskIds: [w.tasks.sign],
    }),
    201,
  );
  const read = (as: Credentials, rest: string, of = id) =>
    send(app, "GET", `/api/v1/initiatives/${of}${rest}`, { as });
  const put = (
    as: Credentials,
    rest: string,
    body: object,
    tag: string,
    key: string = randomUUID(),
  ) =>
    send(app, "PUT", `/api/v1/initiatives/${id}${rest}`, {
      as,
      body: { ...body },
      headers: { "Idempotency-Key": key, "If-Match": tag },
    });
  const look = async (as: Credentials, outcomeId: string) =>
    linkOf(await read(as, `/outcomes/${outcomeId}`));
  const putLink = (
    as: Credentials,
    outcomeId: string,
    linked: boolean,
    tag: string,
    key?: string,
  ) => put(as, `/outcomes/${outcomeId}`, { linked }, tag, key);
  const set = async (as: Credentials, outcomeId: string, linked: boolean) =>
    putLink(as, outcomeId, linked, (await look(as, outcomeId)).etag);
  const include = async (as: Credentials, taskId: string, included = true) => {
    const { body } = await read(as, `/tasks/${taskId}`);
    const { etag } = InitiativeTask.parse(body);
    const sent = await put(as, `/tasks/${taskId}`, { included }, etag);
    expect(sent.status, sent.text).toBe(200);
  };
  const linked = async (as: Credentials, of = id) =>
    InitiativeOutcomeList.parse(
      (await read(as, "/outcomes", of)).body,
    ).data.map((row) => row.id);
  const counts = async (as: Credentials, of = id) => {
    const { body } = await read(as, "/tasks", of);
    const { counts } = RequiredWorkPage.parse(body);
    return [counts.required, counts.remaining, counts.needsReview];
  };
  const places = async (taskId: string) =>
    (
      await pool.query(
        "select last_team_id as team, last_outcome_id as project from required_task where task_id = $1",
        [taskId],
      )
    ).rows;
  return {
    ...{ ...w, pool, project, secret, id, read, look, putLink, set, include },
    ...{ linked, counts, places },
  };
}

test("a linked project supplies tasks, and its required tasks need review until it is linked again", async () => {
  const w = await linkedWorld();
  const { foreign } = w.tasks;
  const before = await w.look(w.mia, w.docs);
  expect(before).toMatchObject({ id: w.docs, name: "Docs", linked: false });
  expect(await w.linked(w.mia)).toEqual([w.home]);
  refused(await w.read(w.mia, `/tasks/${foreign}`), "not-found");

  const link = linkOf(await w.set(w.mia, w.docs, true));
  expect(link).toEqual({ ...before, linked: true, etag: link.etag });
  expect(await w.linked(w.coder)).toEqual([w.docs, w.home]);
  const first = (await w.read(w.mia, "/outcomes?limit=1")).body;
  const rest = `/outcomes?cursor=${InitiativeOutcomeList.parse(first).nextCursor}`;
  const last = { data: [await w.look(w.mia, w.home)], nextCursor: null };
  expect((await w.read(w.mia, rest)).body).toEqual(last);
  expect(await w.counts(w.mia)).toEqual([1, 1, 0]);
  await w.include(w.mia, foreign);
  expect(await w.counts(w.mia)).toEqual([2, 2, 0]);
  const { rows: decisions } = await w.pool.query("table scope_decision");

  expect(linkOf(await w.set(w.mia, w.docs, true))).toEqual(link);
  expect(linkOf(await w.set(w.coder, w.docs, false)).linked).toBe(false);
  expect(await w.linked(w.mia)).toEqual([w.home]);
  expect(await w.counts(w.mia)).toEqual([2, 1, 1]);
  const stale = await w.putLink(w.mia, w.docs, true, before.etag);
  refused(stale, "precondition-failed");
  const again = linkOf(await w.set(w.mia, w.docs, true));
  expect(again.etag).not.toBe(link.etag);
  expect(await w.counts(w.mia)).toEqual([2, 2, 0]);
  expect((await w.pool.query("table scope_decision")).rows).toEqual(decisions);

  refused(await w.set(w.mia, w.home, false), "home-outcome-linked");
});

test.each(["move", "unlink"] as const)(
  "a task that moves into a project while it is unlinked needs review when the %s is first",
  async (first) => {
    const w = await linkedWorld();
    const { sign } = w.tasks;
    const { etag } = linkOf(await w.set(w.mia, w.docs, true));
    const gate = await heldTransaction(w.workspace);
    await gate.query("select pg_advisory_xact_lock(1, 0)");
    const move = () =>
      patchTask(w.workspace, w.lou, sign, { outcomeId: w.docs });
    const unlink = () => w.putLink(w.mia, w.docs, false, etag);
    const [earlier, later] = first === "move" ? [move, unlink] : [unlink, move];
    const sent = await runInLockOrder(w.workspace, gate, earlier, later);
    expect(sent.map(({ status }) => status)).toEqual([200, 200]);
    const left = first === "move" ? w.docs : w.home;
    expect(await w.places(sign)).toEqual([{ team: w.eng.id, project: left }]);
    expect(await w.counts(w.mia)).toEqual([1, 0, 1]);
    linkOf(await w.set(w.mia, w.docs, true));
    expect(await w.places(sign)).toEqual([{ team: w.eng.id, project: w.docs }]);
    expect(await w.counts(w.mia)).toEqual([1, 1, 0]);
  },
);

test("a task that changes its team in an unlinked project needs review after its former team is deleted", async () => {
  const w = await linkedWorld();
  const { app } = w.workspace;
  const shared = { name: "Site", leadTeamId: w.eng.id, teamIds: [w.hid.id] };
  const site = result(await w.projects.create(shared), 201).id;
  const { id } = await newTask(w.workspace, w.lou, {
    ...{ title: "Publish", teamId: w.hid.id, outcomeId: site },
  });
  linkOf(await w.set(w.lou, site, true));
  await w.include(w.lou, id);
  linkOf(await w.set(w.lou, site, false));
  written(await patchTask(w.workspace, w.lou, id, { projectId: w.eng.id }));
  expect(await w.counts(w.lou)).toEqual([2, 1, 1]);
  const team = `/api/v1/teams/${w.hid.key}`;
  const as = w.lou;
  const preview = await send(app, "GET", `${team}/deletion-preview`, { as });
  const { token } = TeamDeletionPreview.parse(preview.body);
  const deleted = await send(app, "POST", `${team}/delete`, {
    ...{ as, body: { key: w.hid.key, token } },
    headers: { "Idempotency-Key": "delete" },
  });
  expect(deleted.status, deleted.text).toBe(200);
  for (const reader of [w.lou, w.mia])
    expect(await w.counts(reader)).toEqual([2, 1, 1]);
  await w.include(w.mia, id, false);
  expect(await w.counts(w.lou)).toEqual([1, 1, 0]);
});

test("of two changes of one link with one token one wins and the other gets 412", async () => {
  const w = await linkedWorld();
  const { etag } = await w.look(w.mia, w.docs);
  const gate = await heldTransaction(w.workspace);
  await gate.query("select from outcome where id = $1 for update", [w.docs]);
  const link = (as: Credentials) => () => w.putLink(as, w.docs, true, etag);
  const race = [link(w.mia), link(w.coder)] as const;
  const [first, second] = await runInLockOrder(w.workspace, gate, ...race);
  expect(linkOf(first).linked).toBe(true);
  refused(second, "precondition-failed");
  const { rows } = await w.pool.query(
    "select version from initiative_outcome where outcome_id = $1",
    [w.docs],
  );
  expect(rows).toEqual([{ version: 1 }]);
});

test("a hidden linked project changes no byte of a reader's answers and blocks no edit", async () => {
  const w = await linkedWorld();
  const hidden = await newTask(w.workspace, w.lou, {
    ...{ title: "Hidden", teamId: w.hid.id, outcomeId: w.secret },
  });
  linkOf(await w.set(w.mia, w.docs, true));
  await w.include(w.mia, w.tasks.foreign);
  const answers = async () => {
    const sent = [await w.list(w.mia)];
    for (const rest of [
      ...["", "/outcomes", "/outcomes?limit=1", "/tasks", "/tasks?limit=1"],
      ...[`/outcomes/${w.docs}`, `/tasks/${w.tasks.sign}`],
      ...[`/tasks?outcomeId=${w.secret}`, `/tasks/${hidden.id}`],
    ])
      sent.push(await w.read(w.mia, rest));
    return sent.map(({ status, text, headers }) => [
      ...[status, text, headers.get("ETag")],
    ]);
  };
  const before = await answers();
  const { etag } = await w.look(w.mia, w.docs);
  linkOf(await w.set(w.lou, w.secret, true));
  expect(await answers()).toEqual(before);
  await w.include(w.lou, hidden.id);
  expect(await w.counts(w.lou)).toEqual([3, 3, 0]);
  expect(await answers()).toEqual(before);

  const unknown = [];
  const gate = await heldTransaction(w.workspace);
  await gate.query("select from outcome where id = $1 for update", [w.secret]);
  await gate.query("select from project where id = $1 for update", [w.hid.id]);
  for (const outcomeId of [w.secret, randomUUID()]) {
    unknown.push(await w.read(w.mia, `/outcomes/${outcomeId}`));
    for (const linked of [true, false])
      unknown.push(await w.putLink(w.mia, outcomeId, linked, etag));
    const change = { linkedOutcomeIds: [outcomeId] };
    const tag = await w.setTag(w.mia);
    unknown.push(await w.create(w.mia, tag, randomUUID(), change));
  }
  for (const answer of unknown) refused(answer, "not-found");
  expect(new Set(unknown.map(({ text }) => text)).size).toBe(1);
  await gate.end("ROLLBACK");

  linkOf(await w.set(w.lou, w.secret, false));
  expect(await answers()).toEqual(before);
  await w.projects.archive(w.secret);
  linkOf(await w.putLink(w.mia, w.docs, false, etag));
});

test("a replay after the caller lost the linked project gets 404, and a replayed creation shows no sign of it", async () => {
  const w = await linkedWorld();
  const { etag } = await w.look(w.lou, w.secret);
  const link = (key = "same") => w.putLink(w.lou, w.secret, true, etag, key);
  const saved = linkOf(await link());
  const replay = await link();
  expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
  expect(linkOf(replay)).toEqual(saved);
  const tag = await w.setTag(w.lou);
  const create = () =>
    w.create(w.lou, tag, "creation", { linkedOutcomeIds: [w.secret] });
  const created = initiativeOf(await create(), 201);
  expect(await w.linked(w.lou, created.id)).toEqual([w.secret, w.home]);
  await w.pool.query(
    "delete from project_member where project_id = $1 and actor_id = $2",
    [w.hid.id, w.louId],
  );
  const lost = refused(await link(), "not-found");
  expect(refused(await link("new"), "not-found")).toEqual(lost);
  expect(initiativeOf(await create(), 201)).toEqual(created);
  expect(await w.linked(w.lou, created.id)).toEqual([w.home]);
});

test("an initiative starts in a home without tasks when a linked project supplies them, or nothing is saved", async () => {
  const w = await linkedWorld();
  const empty = await w.project("Empty", w.eng.id);
  const { etag } = InitiativeList.parse((await w.list(w.mia, empty)).body);
  const taskIds = [w.tasks.foreign];
  const create = (change: object) =>
    w.create(w.mia, etag, randomUUID(), { taskIds, ...change }, empty);
  refused(await create({}), "not-found");
  refused(await create({ linkedOutcomeIds: [w.docs, w.secret] }), "not-found");
  const linkedOutcomeIds = [w.docs, empty, w.docs];
  await w.projects.archive(w.docs);
  refused(await create({ linkedOutcomeIds }), "outcome-archived");
  await w.projects.restore(w.docs);
  expect(await w.count()).toBe(1);
  const { id } = initiativeOf(await create({ linkedOutcomeIds }), 201);
  expect(await w.linked(w.mia, id)).toEqual([empty, w.docs]);
  expect(await w.counts(w.mia, id)).toEqual([1, 1, 0]);
  const place = { team: w.eng.id, project: w.docs };
  expect(await w.places(w.tasks.foreign)).toEqual([place]);
});

test("an archived project keeps its link, and so does a withdrawn initiative", async () => {
  const w = await linkedWorld();
  linkOf(await w.set(w.mia, w.docs, true));
  for (const archived of [w.docs, w.home]) {
    await w.projects.archive(archived);
    for (const linked of [true, false])
      refused(await w.set(w.mia, w.docs, linked), "outcome-archived");
    await w.projects.restore(archived);
  }
  await w.pool.query("update initiative set withdrawn = true");
  refused(await w.set(w.mia, w.docs, false), "initiative-withdrawn");
  expect(await w.linked(w.mia)).toEqual([w.docs, w.home]);
});

test("REST, the CLI and MCP link and show the same projects", {
  timeout: 60_000,
}, async () => {
  const w = await linkedWorld();
  const as = await personalToken(w.workspace, w.mia, ["read", "tasks:write"]);
  const url = await listen(w.workspace.app);
  const { cli, connect } = clientsOf(url, as.secret, "initiative");
  const [stdio, http] = await Promise.all([connect("stdio"), connect("/mcp")]);
  const target = { initiativeId: w.id, outcomeId: w.docs };
  const agreed = async () => {
    const { body: list } = await w.read(as, "/outcomes");
    expect(await cli(["projects", w.id])).toEqual(list);
    const link = await w.look(as, w.docs);
    expect(await cli(["project", w.id, w.docs])).toEqual(link);
    for (const mcp of [stdio, http]) {
      const all = { initiativeId: w.id };
      expect(await toolAnswer(mcp, "list_initiative_outcomes", all)).toEqual(
        list,
      );
      const uri = `resolay://initiatives/${w.id}/outcomes`;
      expect(await resourceAnswer(mcp, uri)).toEqual(list);
      expect(await toolAnswer(mcp, "get_initiative_outcome", target)).toEqual(
        link,
      );
    }
    return link;
  };
  const { etag } = await agreed();
  const byCli = ["--idempotency-key", "cli", "--if-match", etag];
  const link = () => cli(["link", w.id, w.docs, ...byCli]);
  const linked = InitiativeOutcome.parse(await link());
  expect(linked).toEqual({ ...(await agreed()), linked: true });
  expect(await link()).toEqual({ ...linked, notice: replayNotice });
  const change = { linked: false, idempotencyKey: "tool" };
  const call = { ...target, ...change, ifMatch: linked.etag };
  const unlinked = await toolAnswer(stdio, "save_initiative_outcome", call);
  expect(unlinked).toEqual({ ...(await agreed()), linked: false });
  const again = await toolAnswer(http, "save_initiative_outcome", call);
  expect(again).toEqual({ ...Object(unlinked), notice: replayNotice });
  const creation = {
    ...{ ...w.body, outcomeId: w.home, taskIds: [w.tasks.foreign] },
    ...{ linkedOutcomeIds: [w.docs], idempotencyKey: "creation" },
    ifMatch: await w.setTag(w.mia),
  };
  const created = await toolAnswer(http, "save_initiative", creation);
  const { id } = Object(created);
  expect(await w.linked(w.mia, id)).toEqual([w.docs, w.home]);
  const path = `${w.path(w.docs)}?linked=true`;
  const { body: list } = await send(w.workspace.app, "GET", path, { as });
  expect(InitiativeList.parse(list).data).toEqual([created]);
  expect(await cli(["list", "--project", w.docs, "--linked"])).toEqual(list);
  for (const mcp of [stdio, http]) {
    const args = { outcomeId: w.docs, linked: true };
    expect(await toolAnswer(mcp, "list_initiatives", args)).toEqual(list);
    const uri = `resolay://outcomes/${w.docs}/initiatives?linked=true`;
    expect(await resourceAnswer(mcp, uri)).toEqual(list);
  }
});

test("a project lists the linked initiatives whose home the reader can open, and no sign of the others", async () => {
  const w = await linkedWorld();
  const { app } = w.workspace;
  const pat = await person(w.workspace, "pat");
  const ann = await person(w.workspace, "ann");
  const bot = await addAgentCreatedBy(w.workspace, pat, "bot");
  const ops = await createProject(w.workspace, w.lou, "OPS");
  await setMember(w.workspace, "OPS", pat.id, "member", w.lou);
  await setMember(w.workspace, "HID", ann.id, "member", w.lou);
  const fields = { name: "Shared", leadTeamId: ops.id, teamIds: [w.eng.id] };
  const shared = result(await w.projects.create(fields), 201).id;
  const outside = await agentToken(w.workspace, bot);
  const readers = [w.lou, w.mia, pat.credentials, ann.credentials, outside];
  const read = (as: Credentials, query = "", of: string = shared) =>
    send(app, "GET", `${w.path(of)}?linked=true${query}`, { as });
  const pages = async (as: Credentials, query = "") => {
    const ids: string[][] = [];
    let next: string | null = "";
    while (next !== null) {
      const sent = await read(as, `&limit=1${query}${next}`);
      if (sent.status === 404) return refused(sent, "not-found").title;
      const { data, nextCursor } = InitiativeList.parse(sent.body);
      ids.push(data.map(({ id }) => id));
      next = nextCursor && `&cursor=${nextCursor}`;
    }
    return ids;
  };
  const seen = (query?: string) =>
    Promise.all(readers.map((as) => pages(as, query)));
  const before = await read(pat.credentials);
  const add = async (of: string, taskId: string) => {
    const { etag } = InitiativeList.parse((await w.list(w.lou, of)).body);
    const scope = { taskIds: [taskId], linkedOutcomeIds: [shared] };
    const change = { ...scope, ownerId: w.louId };
    const sent = await w.create(w.lou, etag, randomUUID(), change, of);
    return initiativeOf(sent, 201);
  };
  const plan = { title: "Plan", teamId: w.hid.id, outcomeId: w.secret };
  const first = await add(w.home, w.tasks.sign);
  const secret = await add(
    w.secret,
    (await newTask(w.workspace, w.lou, plan)).id,
  );
  const last = await add(w.home, w.tasks.sign);

  const unknown = refused(await read(w.mia, "", randomUUID()), "not-found");
  const none = unknown.title;
  const all = [[last.id], [secret.id], [first.id]];
  expect(await seen()).toEqual([
    all,
    [[last.id], [first.id]],
    [[]],
    none,
    none,
  ]);
  expect((await read(pat.credentials)).text).toBe(before.text);
  for (const as of [ann.credentials, outside])
    expect(refused(await read(as), "not-found")).toEqual(unknown);
  for (const { body } of [
    await w.list(w.lou, shared),
    await read(w.lou, "", w.home),
  ])
    expect(InitiativeList.parse(body).data).toEqual([]);

  await w.pool.query(
    "update initiative_outcome set linked = false where initiative_id = $1 and outcome_id = $2",
    [first.id, shared],
  );
  initiativeOf(await w.edit(w.mia, last, { withdrawn: true }), 200);
  expect(await seen()).toEqual([[[secret.id]], [[]], [[]], none, none]);
  const withdrawn = [[last.id]];
  expect(await seen("&withdrawn=true")).toEqual([
    withdrawn,
    withdrawn,
    [[]],
    none,
    none,
  ]);
  await w.pool.query(
    "delete from project_member where (project_id, actor_id) in (($1, $2), ($3, $4))",
    [w.hid.id, w.louId, w.eng.id, w.miaId],
  );
  expect(await seen()).toEqual([[[]], none, [[]], none, none]);
});
