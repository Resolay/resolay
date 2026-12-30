import type { Event, Task, TeamVisibility } from "@resolay/schema";
import { describe, expect, test, vi } from "vitest";
import { send } from "./client.ts";
import {
  addAgent,
  adminId,
  changeVisibility,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  eventsOf,
  lastSeq,
  newTask,
  patchTask,
  person,
  readTask,
  refused,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

async function systemId(workspace: Workspace): Promise<string> {
  const { rows } = await workspace.pool.query<{ id: string }>(
    "SELECT id FROM actor WHERE kind = 'system'",
  );
  return rows[0]?.id ?? "";
}

async function team() {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const cara = await person(workspace, "cara");
  const coder = await addAgent(workspace, "coder");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  const ops = await createProject(workspace, alice.credentials, "OPS");
  for (const key of ["ENG", "OPS"]) {
    for (const id of [bob.id, cara.id, coder.id]) {
      await setMember(workspace, key, id, "member", alice.credentials);
    }
  }
  const task = (projectId: string, fields: Record<string, unknown>) =>
    newTask(workspace, alice.credentials, {
      projectId,
      title: "Work",
      ...fields,
    });
  return { workspace, alice, bob, cara, coder, eng, ops, task };
}

function systemEvents(events: readonly Event[]) {
  return events.filter((event) => event.actor.kind === "system");
}

describe("leaving a project", () => {
  test("returns every task the actor delegates in that project, open or closed, to its assignee with a system handoff note", async () => {
    const { workspace, alice, bob, cara, eng, ops, task } = await team();
    const open = await task(eng.id, {
      assigneeId: alice.id,
      delegateId: bob.id,
    });
    const closed = await task(eng.id, {
      assigneeId: alice.id,
      delegateId: bob.id,
      statusId: await statusIdOf(
        workspace,
        "ENG",
        "completed",
        alice.credentials,
      ),
    });
    const unassigned = await task(eng.id, { delegateId: bob.id });
    const othersBall = await task(eng.id, {
      assigneeId: alice.id,
      delegateId: cara.id,
    });
    const owned = await task(eng.id, { assigneeId: bob.id });
    const elsewhere = await task(ops.id, {
      assigneeId: alice.id,
      delegateId: bob.id,
    });

    const left = await send(
      workspace.app,
      "DELETE",
      `/api/v1/projects/ENG/members/${bob.id}`,
      { as: bob.credentials },
    );
    expect(left.status).toBe(204);

    const read = (ref: Task) => readTask(workspace, alice.credentials, ref.id);
    expect(await read(open)).toMatchObject({
      assigneeId: alice.id,
      delegateId: null,
      holderId: alice.id,
      version: 2,
    });
    expect(await read(closed)).toMatchObject({
      assigneeId: alice.id,
      delegateId: null,
      holderId: alice.id,
    });
    expect((await read(closed)).completedAt).not.toBeNull();
    expect(await read(unassigned)).toMatchObject({
      assigneeId: null,
      delegateId: null,
      holderId: null,
    });
    expect(await read(othersBall)).toEqual(othersBall);
    expect(await read(owned)).toEqual(owned);
    expect(await read(elsewhere)).toEqual(elsewhere);

    const system = await systemId(workspace);
    const returned = systemEvents(
      await eventsOf(workspace, open.id, alice.credentials),
    );
    expect(
      returned.map((event) => [event.type, event.actor.id, event.actor.kind]),
    ).toEqual([
      ["task.updated", system, "system"],
      ["task.delegated", system, "system"],
      ["comment.created", system, "system"],
    ]);
    const [, delegated, commented] = returned;
    if (delegated?.type !== "task.delegated") throw new Error("not delegated");
    expect(delegated.data.delegate).toEqual({
      previous: {
        id: bob.id,
        kind: "human",
        handle: "bob",
        displayName: "bob",
      },
      current: null,
    });
    expect(delegated.data.change.changes).toEqual({
      delegateId: { from: bob.id, to: null },
    });
    if (commented?.type !== "comment.created") throw new Error("no comment");
    expect(commented.data.object).toMatchObject({
      type: "handoff",
      authorId: system,
      changeId: delegated.data.change.id,
      body: "@bob left the team, so the task returns to its assignee.",
    });
    expect(commented.data.mentions).toEqual([bob.id]);
  });

  test("a hand-off to an actor after they left the project is refused", async () => {
    const { workspace, alice, coder, eng, task } = await team();
    const target = await task(eng.id, { assigneeId: alice.id });
    await send(
      workspace.app,
      "DELETE",
      `/api/v1/projects/ENG/members/${coder.id}`,
      { as: alice.credentials },
    );
    const body = refused(
      await patchTask(workspace, alice.credentials, target.id, {
        delegateId: coder.id,
        handoffNote: "Please take this.",
      }),
      "actor-not-member",
    );
    expect(body.actorIds).toEqual([coder.id]);
    expect(await readTask(workspace, alice.credentials, target.id)).toEqual(
      target,
    );
  });
});

describe("deactivating a user", () => {
  test("returns every task they delegate in any project to its assignee, and keeps their assignments", async () => {
    const { workspace, alice, bob, eng, ops, task } = await team();
    const inEng = await task(eng.id, {
      assigneeId: alice.id,
      delegateId: bob.id,
    });
    const closedInOps = await task(ops.id, {
      assigneeId: alice.id,
      delegateId: bob.id,
      statusId: await statusIdOf(
        workspace,
        "OPS",
        "canceled",
        alice.credentials,
      ),
    });
    const owned = await task(eng.id, { assigneeId: bob.id });

    const sent = await send(workspace.app, "PATCH", `/api/v1/users/${bob.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    expect(sent.status).toBe(200);

    for (const returned of [inEng, closedInOps]) {
      expect(
        await readTask(workspace, alice.credentials, returned.id),
      ).toMatchObject({
        assigneeId: alice.id,
        delegateId: null,
        holderId: alice.id,
      });
      const comment = (
        await eventsOf(workspace, returned.id, alice.credentials)
      ).find((event) => event.type === "comment.created");
      expect(comment?.data.object).toMatchObject({
        type: "handoff",
        authorId: await systemId(workspace),
        body: "@bob was deactivated, so the task returns to its assignee.",
      });
    }
    expect(await readTask(workspace, alice.credentials, owned.id)).toEqual(
      owned,
    );

    const handOff = await patchTask(workspace, alice.credentials, inEng.id, {
      delegateId: bob.id,
    });
    expect(refused(handOff, "actor-not-member").actorIds).toEqual([bob.id]);

    const reactivated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${bob.id}`,
      { as: workspace.admin, body: { deactivated: false } },
    );
    expect(reactivated.status).toBe(200);
    written(
      await patchTask(workspace, alice.credentials, inEng.id, {
        delegateId: bob.id,
      }),
    );
  });
});

async function openTeam() {
  const setup = await team();
  const { workspace, alice } = setup;
  const vera = await person(workspace, "vera");
  const change = async (visibility: TeamVisibility) => {
    const sent = await changeVisibility(
      workspace,
      alice.credentials,
      "ENG",
      visibility,
    );
    expect(sent.status, sent.text).toBe(200);
  };
  await change("public");
  return { ...setup, vera, change };
}

describe("making a team private", () => {
  test("returns every task delegated to a person who has not joined, a workspace owner included, and keeps their assignments, the members' tasks and the other teams", async () => {
    const { workspace, alice, bob, coder, vera, eng, ops, task, change } =
      await openTeam();
    const owner = await adminId(workspace);
    const lead = alice.id;
    const open = await task(eng.id, { assigneeId: lead, delegateId: vera.id });
    const closed = await task(eng.id, {
      assigneeId: lead,
      delegateId: vera.id,
      statusId: await statusIdOf(
        workspace,
        "ENG",
        "completed",
        alice.credentials,
      ),
    });
    const unassigned = await task(eng.id, { delegateId: vera.id });
    const ownersBall = await task(eng.id, {
      assigneeId: vera.id,
      delegateId: owner,
    });
    const kept = [
      await task(eng.id, { assigneeId: lead, delegateId: bob.id }),
      await task(eng.id, { assigneeId: lead, delegateId: coder.id }),
      await task(eng.id, { assigneeId: vera.id }),
      await task(ops.id, { assigneeId: lead, delegateId: bob.id }),
    ];
    const seq = await lastSeq(workspace);

    await change("private");

    const read = (id: string) => readTask(workspace, alice.credentials, id);
    const returned = { delegateId: null };
    expect(await read(open.id)).toMatchObject({
      ...returned,
      assigneeId: lead,
      holderId: lead,
    });
    expect(await read(closed.id)).toMatchObject({
      ...returned,
      assigneeId: lead,
      holderId: lead,
    });
    expect(await read(unassigned.id)).toMatchObject({
      ...returned,
      assigneeId: null,
      holderId: null,
    });
    expect(await read(ownersBall.id)).toMatchObject({
      ...returned,
      assigneeId: vera.id,
      holderId: vera.id,
    });
    for (const each of kept) expect(await read(each.id)).toEqual(each);

    const note = (await eventsOf(workspace, open.id, alice.credentials)).at(-1);
    expect(note).toMatchObject({
      type: "comment.created",
      actor: { kind: "system" },
      data: {
        object: {
          type: "handoff",
          body: "@vera has not joined the team, which is now private, so the task returns to its assignee.",
        },
      },
    });
    const { rows } = await workspace.pool.query(
      "SELECT type, team_public AS public FROM event WHERE seq > $1 ORDER BY seq",
      [seq],
    );
    const returnedEvents = [
      "task.updated",
      "task.delegated",
      "comment.created",
    ].map((type) => ({ type, public: false }));
    expect(rows).toEqual([
      { type: "project.updated", public: true },
      ...Array(4).fill(returnedEvents).flat(),
    ]);
  });

  test("returns more tasks than one insert of their events can hold, in one run of the log", async () => {
    const { workspace, alice, vera, eng, task, change } = await openTeam();
    const { pool } = workspace;
    const count = 1681;
    const { id } = await task(eng.id, {
      assigneeId: alice.id,
      delegateId: vera.id,
    });
    await pool.query(
      `WITH alias AS (
         INSERT INTO task_alias (project_id, number, task_id)
         SELECT project_id, number + n, uuidv7()
         FROM task, generate_series(2, $2::int) n WHERE id = $1
         RETURNING *
       )
       INSERT INTO task (id, project_id, number, creator_id, title, status_id, assignee_id, delegate_id)
       SELECT alias.task_id, alias.project_id, alias.number, creator_id, title, status_id, assignee_id, delegate_id
       FROM task, alias WHERE id = $1`,
      [id, count],
    );
    const seq = await lastSeq(workspace);

    await change("private");

    const { rows: left } = await pool.query(
      "SELECT id FROM task WHERE delegate_id = $1",
      [vera.id],
    );
    expect(left).toEqual([]);
    const { rows } = await pool.query<{ type: string; task_id: string }>(
      "SELECT seq::int, type, task_id FROM event WHERE seq > $1 ORDER BY seq",
      [seq],
    );
    const returned = rows.slice(1).filter((_, index) => index % 3 === 0);
    expect(new Set(returned.map((row) => row.task_id)).size).toBe(count);
    expect(rows).toEqual(
      [
        { type: "project.updated", task_id: null },
        ...returned.flatMap(({ task_id }) =>
          ["task.updated", "task.delegated", "comment.created"].map((type) => ({
            type,
            task_id,
          })),
        ),
      ].map((row, index) => ({ seq: seq + 1 + index, ...row })),
    );
    expect(await lastSeq(workspace)).toBe(seq + 1 + 3 * count);
  }, 240_000);

  test("a change that fails while it returns a task leaves the team public and every task, event and audit entry as they were", async () => {
    const { workspace, alice, vera, eng, task } = await openTeam();
    const target = await task(eng.id, {
      assigneeId: alice.id,
      delegateId: vera.id,
    });
    const stored = async () => {
      const { rows } = await workspace.pool.query(
        "SELECT (SELECT visibility FROM project WHERE key = 'ENG'), (SELECT last_seq FROM event_log_head), (SELECT count(*) FROM auth_audit)",
      );
      return rows;
    };
    const before = await stored();
    await workspace.pool.query(
      `CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
       CREATE TRIGGER refuse BEFORE INSERT ON comment FOR EACH ROW EXECUTE FUNCTION refuse()`,
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const sent = await changeVisibility(
      workspace,
      alice.credentials,
      "ENG",
      "private",
    );
    errors.mockRestore();
    expect(sent.status).toBe(500);
    expect(await stored()).toEqual(before);
    expect(await readTask(workspace, alice.credentials, target.id)).toEqual(
      target,
    );
  });
});

const rounds = 25;

describe("hand-offs racing a departure", () => {
  test("a hand-off racing the target's leave never leaves a task delegated to a non-member", {
    timeout: 120_000,
  }, async () => {
    const { workspace, alice, bob, eng, task } = await team();
    const outcomes = new Map<string, number>();
    for (let round = 0; round < rounds; round++) {
      await setMember(workspace, "ENG", bob.id, "member", alice.credentials);
      const target = await task(eng.id, { assigneeId: alice.id });
      const [handOff, leave] = await Promise.all([
        patchTask(workspace, alice.credentials, target.id, {
          delegateId: bob.id,
          handoffNote: "Yours.",
        }),
        send(
          workspace.app,
          "DELETE",
          `/api/v1/projects/ENG/members/${bob.id}`,
          {
            as: bob.credentials,
          },
        ),
      ]);
      expect(leave.status).toBe(204);
      expect([200, 422]).toContain(handOff.status);
      const outcome =
        handOff.status === 200 ? "handed-then-returned" : "refused";
      outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
      expect(
        await readTask(workspace, alice.credentials, target.id),
      ).toMatchObject({ delegateId: null, holderId: alice.id });
    }
    const { rows } = await workspace.pool.query(
      `SELECT task.id FROM task
       LEFT JOIN project_member ON project_member.project_id = task.project_id
         AND project_member.actor_id = task.delegate_id
       WHERE task.delegate_id IS NOT NULL AND project_member.actor_id IS NULL`,
    );
    expect(rows).toEqual([]);
    expect([...outcomes.values()].reduce((a, b) => a + b, 0)).toBe(rounds);
  });

  test("a hand-off racing the target's deactivation never leaves a task delegated to a deactivated actor", {
    timeout: 120_000,
  }, async () => {
    const { workspace, alice, cara, eng, task } = await team();
    for (let round = 0; round < rounds; round++) {
      const target = await task(eng.id, { assigneeId: alice.id });
      const [handOff, deactivation] = await Promise.all([
        patchTask(workspace, alice.credentials, target.id, {
          delegateId: cara.id,
        }),
        send(workspace.app, "PATCH", `/api/v1/users/${cara.id}`, {
          as: workspace.admin,
          body: { deactivated: true },
        }),
      ]);
      expect(deactivation.status).toBe(200);
      expect([200, 422]).toContain(handOff.status);
      expect(
        await readTask(workspace, alice.credentials, target.id),
      ).toMatchObject({ delegateId: null });
      const back = await send(
        workspace.app,
        "PATCH",
        `/api/v1/users/${cara.id}`,
        { as: workspace.admin, body: { deactivated: false } },
      );
      expect(back.status).toBe(200);
    }
  });

  test("a hand-off to a person who has not joined, racing the change to private, never leaves a task delegated to them", {
    timeout: 120_000,
  }, async () => {
    const { workspace, alice, vera, eng, task, change } = await openTeam();
    for (let round = 0; round < rounds; round++) {
      if (round > 0) await change("public");
      const target = await task(eng.id, { assigneeId: alice.id });
      const [handOff] = await Promise.all([
        patchTask(workspace, alice.credentials, target.id, {
          delegateId: vera.id,
          handoffNote: "Yours.",
        }),
        change("private"),
      ]);
      if (handOff.status !== 200) refused(handOff, "actor-not-member");
      expect(
        await readTask(workspace, alice.credentials, target.id),
      ).toMatchObject({ delegateId: null, holderId: alice.id });
    }
  });
});
