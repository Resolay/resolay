import { randomUUID } from "node:crypto";
import { OutcomeUpdate, page, TeamDeletionPreview } from "@resolay/schema";
import { sql } from "drizzle-orm";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  adminId,
  agentToken,
  changeVisibility,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import { listed, outcomes, result } from "./outcome-fixtures.ts";
import { lastSeq, person, refused } from "./task-fixtures.ts";

const fields = { body: "**Ready** for review", health: "onTrack" };

function updates({ app }: Workspace, as: Credentials, id: string) {
  const path = `/api/v1/outcomes/${id}/updates`;
  return {
    list: (query = "") => send(app, "GET", path + query, { as }),
    post: (key: string = randomUUID(), body: unknown = fields) =>
      send(app, "POST", path, {
        as,
        body,
        headers: { "Idempotency-Key": key },
      }),
    edit: (
      updateId: string,
      body: unknown = { health: "atRisk" },
      version = 1,
    ) =>
      send(app, "PATCH", `${path}/${updateId}`, {
        as,
        body,
        headers: { "If-Match": `"${version}"` },
      }),
    remove: (updateId: string, version = 1) =>
      send(app, "DELETE", `${path}/${updateId}`, {
        as,
        headers: { "If-Match": `"${version}"` },
      }),
  };
}

function saved(sent: Sent, status = 201) {
  expect(sent.status, sent.text).toBe(status);
  const item = OutcomeUpdate.parse(sent.body);
  expect(sent.headers.get("etag")).toBe(`"${item.version}"`);
  return item;
}

async function setup() {
  const w = await setUpWorkspace();
  const lead = await createProject(w, w.admin, "LEAD");
  const other = await createProject(w, w.admin, "OPS");
  const api = outcomes(w, w.admin);
  const { id } = result(
    await api.create({
      name: "Launch",
      leadTeamId: lead.id,
      teamIds: [other.id],
    }),
    201,
  );
  const owner = updates(w, w.admin, id);
  const writer = await person(w, "writer");
  await setMember(w, other.key, writer.id);
  const mine = updates(w, writer.credentials, id);
  return { w, lead, other, api, id, owner, writer, mine };
}

test.each([
  ["participating member", 200, 201, 403, 403],
  ["private team member", 200, 201, 403, 403],
  ["public visitor", 200, 201, 403, 403],
  ["workspace admin in lead team", 200, 201, 403, 204],
  ["workspace admin outside", 404, 404, 404, 404],
  ["workspace owner outside", 404, 404, 404, 404],
  ["read agent", 200, 403, 403, 403],
  ["lead agent", 200, 201, 403, 403],
  ["lost access", 404, 404, 404, 404],
  ["lead team manager", 200, 201, 403, 204],
  ["other team manager", 200, 201, 403, 403],
] as const)(
  "%s can use project updates according to current access",
  async (role, read, post, edit, remove) => {
    const { w, lead, other, id, owner, mine, api, writer } = await setup();
    const original = saved(await mine.post("original"));
    let as: Credentials;
    if (role === "workspace owner outside")
      as = (await addUser(w, "owner", "admin")).credentials;
    else if (role.endsWith("agent")) {
      const agent = await addAgent(w, "reporter");
      await setMember(w, lead.key, agent.id);
      if (role === "lead agent")
        result(await api.edit(id, { leadId: agent.id }));
      as = await agentToken(
        w,
        agent,
        role === "read agent" ? ["read"] : ["read", "tasks:write"],
      );
    } else if (role === "lost access") {
      result(await api.edit(id, { teamIds: [lead.id] }));
      as = writer.credentials;
    } else {
      const viewer = await addUser(
        w,
        "viewer",
        role.startsWith("workspace admin") ? "admin" : "member",
        "viewer@example.test",
        false,
      );
      as = viewer.credentials;
      if (role === "public visitor" || role === "participating member")
        expect(
          (await changeVisibility(w, w.admin, other.key, "public")).status,
        ).toBe(200);
      if (role.endsWith("member") || role === "other team manager")
        await setMember(
          w,
          other.key,
          viewer.id,
          role.endsWith("manager") ? "admin" : "member",
        );
      if (
        role === "workspace admin in lead team" ||
        role === "lead team manager"
      )
        await setMember(
          w,
          lead.key,
          viewer.id,
          role.endsWith("manager") ? "admin" : "member",
        );
    }
    const feed = updates(w, as, id);
    const projects = outcomes(w, as);
    const detail = await projects.get(id);
    const list = listed(await projects.list());
    const answer = await feed.list();
    expect([detail.status, answer.status]).toEqual([read, read]);
    if (read === 200) {
      const latest = {
        id: original.id,
        health: original.health,
        createdAt: original.createdAt,
      };
      expect((detail.body as { latestUpdate: unknown }).latestUpdate).toEqual(
        latest,
      );
      expect(list.data.map((item) => item.latestUpdate)).toEqual([latest]);
      expect(answer.body).toEqual({ data: [original], nextCursor: null });
    } else {
      expect(list.data).toEqual([]);
      refused(await feed.list("?cursor=invalid"), "not-found");
      refused(await feed.list("?limit=0"), "not-found");
      refused(await feed.remove(randomUUID()), "not-found");
    }
    const created = await feed.post();
    expect(created.status, created.text).toBe(post);
    expect((await feed.edit(original.id)).status).toBe(edit);
    expect((await feed.remove(original.id)).status).toBe(remove);
    if (post === 201) {
      const own = saved(created);
      expect(saved(await feed.edit(own.id), 200).version).toBe(2);
      expect((await feed.remove(own.id, 2)).status).toBe(204);
    }
    if (role === "lost access")
      refused(await mine.post("original"), "not-found");
    expect(page(OutcomeUpdate).parse((await owner.list()).body).data).toEqual(
      remove === 204 ? [] : [original],
    );
  },
  30000,
);

test("responses carrying project updates are private and never stored", async () => {
  const { mine } = await setup();
  const posted = await mine.post("private");
  const edited = await mine.edit(saved(posted).id);
  saved(edited, 200);
  const responses = [
    posted,
    edited,
    await mine.post("private"),
    await mine.list(),
  ];
  expect(
    responses.map((answer) => answer.headers.get("cache-control")),
  ).toEqual(responses.map(() => "private, no-store"));
});

test("a post receipt keeps only the ID and a retry returns the current update and ETag", async () => {
  const { w, id, writer, mine } = await setup();
  const original = saved(await mine.post("receipt"));
  const edited = saved(
    await mine.edit(original.id, { body: "Revised", health: "offTrack" }),
    200,
  );
  const { rows } = await w.pool.query(
    "select response_body from idempotency_key where actor_id=$1 and key=$2",
    [writer.id, "receipt"],
  );
  expect.soft(rows).toEqual([{ response_body: { id: original.id } }]);
  const retry = await mine.post("receipt");
  expect.soft(saved(retry)).toEqual(edited);
  expect(retry.headers.get("Idempotency-Replayed")).toBe("true");
  const next = await send(
    w.app,
    "PATCH",
    `/api/v1/outcomes/${id}/updates/${original.id}`,
    {
      as: writer.credentials,
      body: { health: "atRisk" },
      headers: { "If-Match": retry.headers.get("etag") ?? "" },
    },
  );
  expect(saved(next, 200)).toMatchObject({
    id: original.id,
    version: 3,
    health: "atRisk",
  });
});

test("publication order determines the newest update when an earlier request waits for its author", async () => {
  const { w, api, id, writer, mine, owner } = await setup();
  const delayed = await requestDuringChange(w, {
    lock: (tx) =>
      tx.execute(
        sql`select from app_user where actor_id=${writer.id} for no key update`,
      ),
    request: () => mine.post("delayed", { ...fields, health: "offTrack" }),
    beforeCommit: async () => saved(await owner.post()),
  });
  const latest = saved(delayed);
  expect
    .soft((await mine.list()).body)
    .toMatchObject({ data: [latest, { health: "onTrack" }] });
  expect.soft(result(await api.get(id)).latestUpdate?.id).toBe(latest.id);
  expect(
    listed(await api.list()).data.map((item) => item.latestUpdate?.health),
  ).toEqual(["offTrack"]);
}, 30000);

test("the database accepts a Markdown body containing Unicode NEXT LINE", async () => {
  const { mine } = await setup();
  const body = "\u0085";
  expect(saved(await mine.post("unicode", { ...fields, body })).body).toBe(
    body,
  );
});

test("retries, paging, edits and deletion keep the project plan and event log intact", async () => {
  const { w, id, api, mine, owner, writer, lead } = await setup();
  const before = result(await api.get(id));
  const seq = await lastSeq(w);
  const first = saved(await mine.post("once"));
  expect(first).toMatchObject({
    ...fields,
    authorId: writer.id,
    outcomeId: id,
    version: 1,
    editedAt: null,
  });
  const replay = await mine.post("once");
  expect(saved(replay)).toEqual(first);
  expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
  refused(
    await mine.post("once", { ...fields, body: "Changed" }),
    "idempotency-key-reused",
  );
  const second = saved(await owner.post());
  const edited = saved(
    await owner.edit(second.id, { body: "Need help", health: "offTrack" }),
    200,
  );
  expect(edited).toEqual({
    ...second,
    version: 2,
    editedAt: expect.any(String),
    body: "Need help",
    health: "offTrack",
  });
  for (const response of [
    await owner.remove(second.id),
    await owner.edit(second.id),
  ])
    expect(refused(response, "precondition-failed").version).toBe(2);
  const front = page(OutcomeUpdate).parse((await mine.list("?limit=1")).body);
  expect(front.data).toEqual([edited]);
  expect(front.nextCursor).toBeTruthy();
  const project = async () => result(await api.get(id));
  expect(await project()).toEqual({
    ...before,
    latestUpdate: {
      id: second.id,
      health: "offTrack",
      createdAt: second.createdAt,
    },
  });
  expect((await owner.remove(second.id, 2)).status).toBe(204);
  expect((await mine.list(`?cursor=${front.nextCursor}`)).body).toEqual({
    data: [first],
    nextCursor: null,
  });
  expect((await project()).latestUpdate?.id).toBe(first.id);
  expect((await mine.remove(first.id)).status).toBe(204);
  refused(await mine.post("once"), "not-found");
  expect((await project()).latestUpdate).toBeNull();
  expect(listed(await api.list()).data).toEqual([before]);
  expect(await lastSeq(w)).toBe(seq);
  const different = result(
    await api.create({ name: "Other", leadTeamId: lead.id }),
    201,
  );
  const elsewhere = saved(await updates(w, w.admin, different.id).post());
  refused(await owner.edit(elsewhere.id), "not-found");
  refused(await owner.remove(elsewhere.id), "not-found");
});

test("the API and database reject invalid updates and deactivation preserves the author", async () => {
  const { w, id, mine, writer, owner } = await setup();
  for (const [body, health, field] of [
    [" \t\n", "atRisk", "body"],
    ["Plan", "unknown", "health"],
  ] as const) {
    refused(await mine.post("bad", { body, health }), "validation");
    await expect(
      w.pool.query(
        "insert into outcome_update(outcome_id,author_id,body,health) values ($1,$2,$3,$4)",
        [id, writer.id, body, health],
      ),
    ).rejects.toMatchObject({ constraint: `outcome_update_${field}` });
  }
  const original = saved(await mine.post());
  refused(await mine.edit(original.id, {}), "validation");
  refused(await mine.list("?cursor=invalid"), "validation");
  await w.pool.query("update actor set deactivated_at=now() where id=$1", [
    writer.id,
  ]);
  expect((await owner.list()).body).toEqual({
    data: [original],
    nextCursor: null,
  });
});

test("archived projects allow reads and refuse every write including replay", async () => {
  const { api, id, mine } = await setup();
  const item = saved(await mine.post("archive"));
  result(await api.archive(id));
  expect((await mine.list()).body).toEqual({ data: [item], nextCursor: null });
  for (const answer of [
    await mine.post(),
    await mine.post("archive"),
    await mine.edit(item.id),
    await mine.remove(item.id),
  ])
    refused(answer, "outcome-archived");
});

test.each(["archive", "detach", "delete"] as const)(
  "posting before and after %s follows lock order",
  async (action) => {
    const { w, lead, other, api, id, mine, owner } = await setup();
    const { key } = other;
    const preview = async () =>
      TeamDeletionPreview.parse(
        (
          await send(w.app, "GET", `/api/v1/teams/${key}/deletion-preview`, {
            as: w.admin,
          })
        ).body,
      );
    let token = (await preview()).token;
    const change = () =>
      action === "archive"
        ? api.archive(id)
        : action === "detach"
          ? api.edit(id, { teamIds: [lead.id] })
          : send(w.app, "POST", `/api/v1/teams/${key}/delete`, {
              as: w.admin,
              body: { key, token },
              headers: { "Idempotency-Key": randomUUID() },
            });
    const gate = await heldTransaction(w);
    await gate.query("select pg_advisory_xact_lock(1,0)");
    const [posted, changed] = await runInLockOrder(
      w,
      gate,
      () => mine.post(),
      change,
    );
    const item = saved(posted);
    expect(changed.status, changed.text).toBe(200);
    expect((await owner.list()).body).toEqual({
      data: [item],
      nextCursor: null,
    });
    if (action === "archive") result(await api.restore(id));
    if (action === "detach")
      result(await api.edit(id, { teamIds: [lead.id, other.id] }));
    if (action === "delete") {
      const restored = await send(
        w.app,
        "POST",
        `/api/v1/deleted-teams/${other.id}/restore`,
        {
          as: w.admin,
          body: { generation: 1 },
          headers: { "Idempotency-Key": randomUUID() },
        },
      );
      expect(restored.status, restored.text).toBe(200);
      token = (await preview()).token;
    }
    expect((await mine.list()).body).toEqual({
      data: [item],
      nextCursor: null,
    });
    const next = await heldTransaction(w);
    await next.query("select pg_advisory_xact_lock(1,0)");
    const [removed, denied] = await runInLockOrder(w, next, change, () =>
      mine.post(),
    );
    expect(removed.status, removed.text).toBe(200);
    refused(denied, action === "archive" ? "outcome-archived" : "not-found");
    expect((await owner.list()).body).toEqual({
      data: [item],
      nextCursor: null,
    });
  },
  30000,
);

test("only one simultaneous edit can save the same version", async () => {
  const { w, mine } = await setup();
  const { id } = saved(await mine.post());
  const gate = await heldTransaction(w);
  await gate.query("select pg_advisory_xact_lock(1,0)");
  const [first, second] = await runInLockOrder(
    w,
    gate,
    () => mine.edit(id, { body: "First" }),
    () => mine.edit(id, { body: "Second" }),
  );
  expect(saved(first, 200)).toMatchObject({ version: 2, body: "First" });
  expect(refused(second, "precondition-failed").version).toBe(2);
  expect((await mine.list()).body).toEqual({
    data: [first.body],
    nextCursor: null,
  });
}, 30000);

test("a manager who loses the lead team role during deletion cannot remove another author's update", async () => {
  const { w, id, lead, writer, owner } = await setup();
  const item = saved(await owner.post());
  await setMember(w, lead.key, writer.id, "admin");
  const answer = await requestDuringChange(w, {
    lock: (tx) =>
      tx.execute(
        sql`update project_member set role='member' where project_id=${lead.id} and actor_id=${writer.id}`,
      ),
    request: () => updates(w, writer.credentials, id).remove(item.id),
  });
  refused(answer, "forbidden");
  expect((await owner.list()).body).toEqual({ data: [item], nextCursor: null });
}, 30000);

test("one indexed lookup per project supplies a full page of latest updates in one query", async () => {
  const w = await setUpWorkspace();
  const lead = await createProject(w, w.admin, "OPS");
  const author = await adminId(w);
  await w.pool.query(
    `with teams as (
    insert into outcome_team(outcome_id,team_id) select uuidv7(),$1 from generate_series(1,200) returning *
  ), projects as (
    insert into outcome(id,lead_team_id,name) select outcome_id,team_id,'Launch' from teams returning id
  )
  insert into outcome_update(outcome_id,author_id,health,body,created_at,deleted_at)
  select id,$2,case when n=20 then 'offTrack' else 'onTrack' end,'Report',now()+n*interval '1 second',case when n=1 then now() end
  from projects cross join generate_series(1,20) n`,
    [lead.id, author],
  );
  await w.pool.query(
    "analyze outcome_update; analyze outcome; analyze outcome_team",
  );
  const api = outcomes(w, w.admin);
  const measure = async () => {
    const start = performance.now();
    const response = await api.list("?limit=200");
    const elapsed = performance.now() - start;
    const { data } = listed(response);
    expect(data).toHaveLength(200);
    expect(data.every((item) => item.latestUpdate?.health === "offTrack")).toBe(
      true,
    );
    expect(new Set(data.map((item) => item.latestUpdate?.id)).size).toBe(200);
    return elapsed;
  };
  await measure();
  const times = [];
  for (let run = 0; run < 5; run++) times.push(await measure());
  process.stdout.write(`Project list times (ms) ${times.join(", ")}\n`);
  const [project] = listed(await api.list("?limit=1")).data;
  using requests = vi.spyOn(pg.Client.prototype, "query");
  await measure();
  const calls: ReadonlyArray<readonly unknown[]> = requests.mock.calls;
  const statements = calls.flatMap(([config, params]) =>
    config &&
    typeof config === "object" &&
    "text" in config &&
    typeof config.text === "string" &&
    config.text.includes("outcome_update") &&
    Array.isArray(params)
      ? [{ text: config.text, params }]
      : [],
  );
  expect(statements).toHaveLength(1);
  statements.push({
    text: "delete from outcome_update where outcome_id=$1",
    params: [project?.id],
  });
  for (const { text, params } of statements) {
    const plan = await w.pool.query<{ "QUERY PLAN": string }>(
      `explain (analyze,buffers) ${text}`,
      params,
    );
    const lines = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
    process.stdout.write(`${lines}\n`);
    expect(lines).toContain("outcome_update_latest");
  }
}, 30000);
