import { randomUUID } from "node:crypto";
import {
  Commitment,
  CommitmentList,
  InitiativeList,
  replayNotice,
} from "@resolay/schema";
import { expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { purgeDueTeams } from "../src/db/team-purge.ts";
import { type Credentials, listen, type Sent, send } from "./client.ts";
import { personalToken } from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import { initiativeOf, planningWorld } from "./initiative-fixtures.ts";
import { result } from "./outcome-fixtures.ts";
import { clientsOf, resourceAnswer, toolAnswer } from "./planning-clients.ts";
import { act, refused } from "./task-fixtures.ts";

const text =
  "  We keep the import API until the pilot ends.\n\n- No new fields\n";
const settlement = "The pilot ended.\n\nNobody calls it. ";

function commitmentOf(sent: Sent, status: number) {
  expect(sent.status, sent.text).toBe(status);
  const item = Commitment.parse(sent.body);
  expect(sent.body).toEqual(item);
  expect(sent.headers.get("ETag")).toBe(item.etag);
  expect(sent.headers.get("Cache-Control")).toBe("private, no-store");
  return item;
}

async function commitmentWorld() {
  const w = await planningWorld();
  const { app, pool } = w.workspace;
  const path = (of: string) => `/api/v1/outcomes/${of}/commitments`;
  const list = (as: Credentials, query = "", of: string = w.home) =>
    send(app, "GET", path(of) + query, { as });
  const setTag = async (as: Credentials) =>
    CommitmentList.parse((await list(as)).body).etag;
  const post = (
    as: Credentials,
    to: string,
    tag: string,
    key: string,
    body: object,
  ) =>
    send(app, "POST", to, {
      as,
      body,
      headers: { "Idempotency-Key": key, "If-Match": tag },
    });
  const create = (
    as: Credentials,
    tag: string,
    key: string = randomUUID(),
    of: string = w.home,
  ) => post(as, path(of), tag, key, { text });
  const settle = (
    as: Credentials,
    { id, etag }: Pick<Commitment, "id" | "etag">,
    key: string = randomUUID(),
    reason = settlement,
    of: string = w.home,
  ) => post(as, `${path(of)}/${id}/settle`, etag, key, { settlement: reason });
  const get = (as: Credentials, id: string, of: string = w.home) =>
    send(app, "GET", `${path(of)}/${id}`, { as });
  const count = async () =>
    (await pool.query("select from outcome_decision")).rowCount;
  const created = async (as = w.mia) =>
    commitmentOf(await create(as, await setTag(as)), 201);
  const initiatives = { list: w.list, create: w.create };
  return {
    ...{ ...w, initiatives, list, setTag, create, settle, get, count, created },
  };
}

test("a person and an agent commit and settle, and both texts stay as written", async () => {
  const w = await commitmentWorld();
  const project = async () => (await w.projects.get(w.home)).text;
  const before = await project();
  const first = await w.created();
  expect(first).toEqual({
    ...{ id: first.id, outcomeId: w.home, etag: first.etag },
    ...{ text, settlement: null },
  });
  const second = await w.created(w.coder);
  const all = await w.setTag(w.mia);
  const settled = commitmentOf(await w.settle(w.coder, first), 200);
  expect(settled).toEqual({ ...first, settlement, etag: settled.etag });
  expect(settled.etag).not.toBe(first.etag);
  for (const as of [w.mia, w.coder, w.lou]) {
    expect(commitmentOf(await w.get(as, first.id), 200)).toEqual(settled);
    for (const [query, data] of [
      ["", [second, settled]],
      ["?state=open", [second]],
      ["?state=settled", [settled]],
    ] as const)
      expect((await w.list(as, query)).body).toEqual({
        ...{ data, nextCursor: null, etag: all },
      });
    const page = CommitmentList.parse((await w.list(as, "?limit=1")).body);
    expect(page.data).toEqual([second]);
    const next = await w.list(as, `?cursor=${page.nextCursor}`);
    expect(next.body).toMatchObject({ data: [settled], nextCursor: null });
  }
  expect(await project()).toBe(before);
});

test("of two settlements at once with one tag one wins, and it is final", async () => {
  const w = await commitmentWorld();
  const item = await w.created();
  const gate = await heldTransaction(w.workspace);
  await gate.query("select from outcome where id = $1 for update", [w.home]);
  const [won, lost] = await runInLockOrder(
    w.workspace,
    gate,
    () => w.settle(w.mia, item, "mia", "Mia's reason"),
    () => w.settle(w.coder, item, "coder", "Another reason"),
  );
  const settled = commitmentOf(won, 200);
  expect(settled.settlement).toBe("Mia's reason");
  expect(refused(lost, "precondition-failed")).not.toHaveProperty("version");
  refused(await w.settle(w.coder, settled), "commitment-settled");
  expect(commitmentOf(await w.get(w.mia, item.id), 200)).toEqual(settled);
  expect(await w.count()).toBe(2);
});

test("creating with the set tag from before another creation gets 412", async () => {
  const w = await commitmentWorld();
  const tag = await w.setTag(w.mia);
  await w.created();
  const late = await w.create(w.mia, tag);
  expect(refused(late, "precondition-failed")).not.toHaveProperty("version");
  expect(await w.count()).toBe(1);
});

test("a repeat answers the commitment as it is now, and 404 after lost access", async () => {
  const w = await commitmentWorld();
  const tag = await w.setTag(w.mia);
  const create = () => w.create(w.mia, tag, "creation");
  const first = commitmentOf(await create(), 201);
  const settle = () => w.settle(w.mia, first, "settlement");
  const settled = commitmentOf(await settle(), 200);
  for (const [repeat, status] of [
    [create, 201],
    [settle, 200],
  ] as const) {
    const again = await repeat();
    expect(again.headers.get("Idempotency-Replayed")).toBe("true");
    expect(commitmentOf(again, status)).toEqual(settled);
  }
  const member = `/api/v1/teams/ENG/members/${w.miaId}`;
  await act(w.workspace, w.workspace.admin, "DELETE", member);
  for (const sent of [await create(), await settle()]) {
    refused(sent, "not-found");
    expect(sent.headers.has("Idempotency-Replayed")).toBe(false);
  }
  expect(await w.count()).toBe(2);
});

test("a hidden or unknown project or commitment gets one 404 without a hint", async () => {
  const w = await commitmentWorld();
  const leadTeamId = w.hid.id;
  const closed = result(
    await w.projects.create({ name: "Closed", leadTeamId, teamIds: [] }),
    201,
  ).id;
  const { etag } = CommitmentList.parse((await w.list(w.lou, "", closed)).body);
  const inside = await w.create(w.lou, etag, "lou", closed);
  const hidden = commitmentOf(inside, 201);
  const { id } = hidden;
  const answers = [
    await w.list(w.mia, "", closed),
    await w.list(w.mia, "", randomUUID()),
    await w.create(w.mia, etag, "mia", closed),
    await w.get(w.mia, id, closed),
    await w.get(w.mia, id),
    await w.get(w.mia, randomUUID()),
    await w.settle(w.mia, hidden, "closed", settlement, closed),
    await w.settle(w.mia, hidden, "home"),
  ];
  for (const sent of answers) refused(sent, "not-found");
  expect(new Set(answers.map((sent) => sent.text)).size).toBe(1);
  expect(await w.count()).toBe(1);
});

test("a commitment outlives every other team, project and initiative, and an editor settles it", async () => {
  const w = await commitmentWorld();
  const { pool } = w.workspace;
  const lead = { leadTeamId: w.hid.id };
  result(await w.projects.edit(w.home, lead), 200);
  const { etag } = InitiativeList.parse(
    (await w.initiatives.list(w.lou, w.docs)).body,
  );
  const plan = { taskIds: [w.tasks.foreign] };
  initiativeOf(
    await w.initiatives.create(w.lou, etag, "initiative", plan, w.docs),
    201,
  );
  const item = await w.created();
  await pool.query(
    `update project set deleted_at = now() - interval '31 days',
       deletion_deadline = now() - interval '1 day', deletion_generation = 1 where id <> $1`,
    [w.hid.id],
  );
  await purgeDueTeams(database(pool));
  const left = async (query: string) => (await pool.query(query)).rows;
  expect(
    await left("select id from project where removal_finished_at is null"),
  ).toEqual([{ id: w.hid.id }]);
  expect(await left("select id from outcome")).toEqual([{ id: w.home }]);
  expect(await left("select id from initiative")).toEqual([]);
  refused(await w.get(w.mia, item.id), "not-found");
  expect(commitmentOf(await w.get(w.lou, item.id), 200)).toEqual(item);
  const settled = commitmentOf(await w.settle(w.lou, item), 200);
  expect(settled).toEqual({ ...item, settlement, etag: settled.etag });
});

test("the commitments of an archived project can be read and not changed", async () => {
  const w = await commitmentWorld();
  const item = await w.created();
  const tag = await w.setTag(w.mia);
  await w.projects.archive(w.home);
  refused(await w.create(w.mia, tag), "outcome-archived");
  refused(await w.settle(w.mia, item), "outcome-archived");
  expect(commitmentOf(await w.get(w.mia, item.id), 200)).toEqual(item);
  expect((await w.list(w.mia)).body).toMatchObject({ data: [item] });
  expect(await w.count()).toBe(1);
});

test("REST, the CLI, the MCP tools and the MCP resource give the same commitments", {
  timeout: 60_000,
}, async () => {
  const w = await commitmentWorld();
  const as = await personalToken(w.workspace, w.mia, ["read", "tasks:write"]);
  const url = await listen(w.workspace.app);
  const { cli, connect } = clientsOf(url, as.secret, "commitment");
  const [stdio, http, readonly] = await Promise.all([
    connect("stdio"),
    connect("/mcp"),
    connect("/mcp/readonly"),
  ]);
  const ofHome = ["--project", w.home];
  const write = (key: string, etag: string) =>
    ofHome.concat("--idempotency-key", key, "--if-match", etag);
  const replayed = { notice: replayNotice };
  const tag = await w.setTag(as);
  const create = () => cli(["create", ...write("cli", tag)], { text });
  const byCli = Commitment.parse(await create());
  expect(await create()).toEqual({ ...byCli, ...replayed });
  const outcomeId = w.home;
  const call = {
    ...{ outcomeId, text, idempotencyKey: "tool" },
    ifMatch: await w.setTag(as),
  };
  const byTool = Commitment.parse(
    await toolAnswer(stdio, "create_commitment", call),
  );
  const repeated = await toolAnswer(http, "create_commitment", call);
  expect(repeated).toEqual({ ...byTool, ...replayed });
  const end = {
    ...{ outcomeId, commitmentId: byCli.id, settlement },
    ...{ idempotencyKey: "tool-end", ifMatch: byCli.etag },
  };
  const ended = await toolAnswer(http, "settle_commitment", end);
  const settled = commitmentOf(await w.get(as, byCli.id), 200);
  expect(ended).toEqual(settled);
  const settle = ["settle", byTool.id, ...write("cli-end", byTool.etag)];
  expect(await cli(settle, { settlement })).toEqual(
    commitmentOf(await w.get(as, byTool.id), 200),
  );
  const open = await w.created(as);

  const all = (await w.list(as)).body;
  const onlyOpen = (await w.list(as, "?state=open")).body;
  expect(onlyOpen).toMatchObject({ data: [open] });
  expect(await cli(["list", ...ofHome])).toEqual(all);
  expect(await cli(["list", ...ofHome, "--state", "open"])).toEqual(onlyOpen);
  expect(await cli(["get", settled.id, ...ofHome])).toEqual(settled);
  for (const mcp of [stdio, http, readonly]) {
    const tool = (name: string, input: object) =>
      toolAnswer(mcp, name, { outcomeId, ...input });
    expect(await tool("list_commitments", {})).toEqual(all);
    expect(await tool("list_commitments", { state: "open" })).toEqual(onlyOpen);
    const one = { commitmentId: settled.id };
    expect(await tool("get_commitment", one)).toEqual(settled);
    const uri = `resolay://outcomes/${w.home}/commitments`;
    expect(await resourceAnswer(mcp, uri)).toEqual(all);
  }
});
