import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { purgeDueTeams } from "../src/db/team-purge.ts";
import { adminId, createProject, setUpWorkspace } from "./fixtures.ts";
import { outcomes, result } from "./outcome-fixtures.ts";

async function setup() {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const owner = await adminId(workspace);
  const first = await createProject(workspace, admin, "ONE");
  const second = await createProject(workspace, admin, "TWO");
  const api = outcomes(workspace, admin);
  const create = async (leadTeamId: string, teamIds: string[] = []) =>
    result(await api.create({ name: "Work", leadTeamId, teamIds }), 201).id;
  const decide = (
    outcome: string,
    item: string,
    version: number,
    body = "Ship the pilot",
  ) =>
    pool.query(
      "insert into outcome_decision(outcome_id,item_id,version,body,actor_id) values ($1,$2,$3,$4,$5)",
      [outcome, item, version, body, owner],
    );
  const rows = async () =>
    (
      await pool.query(
        "select * from outcome_decision order by outcome_id, item_id, version",
      )
    ).rows;
  return { pool, owner, first, second, create, decide, rows };
}

test.each(["first", "second"] as const)(
  "removing the %s of two teams keeps every decision of the Projects that stay",
  async (removed) => {
    const { pool, create, decide, rows, ...teams } = await setup();
    const going = teams[removed];
    const staying = teams[removed === "first" ? "second" : "first"];
    const shared = await create(staying.id, [going.id]);
    const separate = await create(staying.id);
    const doomed = await create(going.id);
    for (const outcome of [shared, separate, doomed]) {
      const reconciled = randomUUID();
      await decide(outcome, reconciled, 1);
      await decide(outcome, reconciled, 2, "Shipped to half of the users");
      await decide(outcome, randomUUID(), 1);
    }
    const before = await rows();
    expect(before).toHaveLength(9);
    await pool.query(
      `update project set deleted_at=now()-interval '31 days',
       deletion_deadline=now()-interval '1 day', deletion_generation=1 where id=$1`,
      [going.id],
    );
    await purgeDueTeams(database(pool));
    expect(
      (
        await pool.query(
          "select id from project where removal_finished_at is not null",
        )
      ).rows,
    ).toEqual([{ id: going.id }]);
    expect(await rows()).toEqual(
      before.filter((row) => row.outcome_id !== doomed),
    );
  },
);

test("a reconciliation needs the acceptance of the same item in the same Project", async () => {
  const { pool, owner, first, create, decide, rows } = await setup();
  const outcome = await create(first.id);
  const other = await create(first.id);
  const item = randomUUID();
  const orphan = { code: "23503", constraint: "outcome_decision_predecessor" };
  await expect(decide(outcome, item, 2)).rejects.toMatchObject(orphan);
  await decide(other, item, 1);
  await decide(outcome, randomUUID(), 1);
  await expect(decide(outcome, item, 2)).rejects.toMatchObject(orphan);
  await pool.query("delete from outcome_decision");
  await decide(outcome, item, 1);
  await decide(outcome, item, 2, "Shipped");
  await expect(
    pool.query("delete from outcome_decision where version = 1"),
  ).rejects.toMatchObject(orphan);
  const row = {
    outcome_id: outcome,
    item_id: item,
    actor_id: owner,
    created_at: expect.any(Date),
  };
  expect(await rows()).toEqual([
    { ...row, version: 1, body: "Ship the pilot", predecessor: null },
    { ...row, version: 2, body: "Shipped", predecessor: 1 },
  ]);
});

test("blank, repeated, unnamed and unknown decisions are refused", async () => {
  const { pool, owner, first, create, decide, rows } = await setup();
  const outcome = await create(first.id);
  const item = randomUUID();
  await decide(outcome, item, 1);
  await decide(outcome, item, 2);
  const before = await rows();
  for (const body of ["", " \t\n"])
    await expect(decide(outcome, randomUUID(), 1, body)).rejects.toMatchObject({
      code: "23514",
      constraint: "outcome_decision_body",
    });
  for (const version of [1, 2])
    await expect(decide(outcome, item, version)).rejects.toMatchObject({
      code: "23505",
      constraint: "outcome_decision_outcome_id_item_id_version_pk",
    });
  for (const version of [0, 3])
    await expect(decide(outcome, item, version)).rejects.toMatchObject({
      code: "23514",
      constraint: "outcome_decision_version",
    });
  await expect(
    pool.query(
      "insert into outcome_decision(outcome_id,version,body,actor_id) values ($1,1,'Ship',$2)",
      [outcome, owner],
    ),
  ).rejects.toMatchObject({ code: "23502", column: "item_id" });
  await expect(decide(randomUUID(), item, 1)).rejects.toMatchObject({
    code: "23503",
    constraint: "outcome_decision_outcome_id_outcome_id_fk",
  });
  expect(await rows()).toEqual(before);
});
