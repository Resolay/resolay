import { expect, test } from "vitest";
import { addAgent, createProject } from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import { initiativeOf, planningWorld } from "./initiative-fixtures.ts";
import { act, person, refused } from "./task-fixtures.ts";

async function plannedWorld() {
  const w = await planningWorld();
  const sent = await w.create(w.mia, await w.setTag(w.mia), "creation");
  const item = initiativeOf(sent, 201);
  const now = async (as = w.mia) => initiativeOf(await w.get(as, item.id), 200);
  const leave = (actorId: string) =>
    act(
      w.workspace,
      w.workspace.admin,
      "DELETE",
      `/api/v1/teams/ENG/members/${actorId}`,
    );
  return { ...w, item, now, leave };
}

test("of two edits at once with the same tag one wins and the other gets 412", async () => {
  const w = await plannedWorld();
  const gate = await heldTransaction(w.workspace);
  await gate.query("select from outcome where id = $1 for update", [w.home]);
  const [first, second] = await runInLockOrder(
    w.workspace,
    gate,
    () => w.edit(w.mia, w.item, { name: "Mia's", ownerId: w.coderId }),
    () => w.edit(w.coder, w.item, { goal: "Coder's" }),
  );
  const won = initiativeOf(first, 200);
  expect(won).toEqual({
    ...w.item,
    name: "Mia's",
    ownerId: w.coderId,
    etag: won.etag,
  });
  expect(won.etag).not.toBe(w.item.etag);
  expect(refused(second, "precondition-failed")).not.toHaveProperty("version");
  expect(await w.now()).toEqual(won);
});

test("a repeated edit answers the initiative as it is now and writes nothing", async () => {
  const w = await plannedWorld();
  const rename = () => w.edit(w.mia, w.item, { name: "Renamed" }, "same");
  const renamed = initiativeOf(await rename(), 200);
  const later = await w.edit(w.lou, renamed, { name: "Renamed later" });
  const again = await rename();
  expect(again.headers.get("Idempotency-Replayed")).toBe("true");
  expect(initiativeOf(again, 200)).toEqual(initiativeOf(later, 200));
  expect(await w.now()).toEqual(later.body);
});

test("a repeated edit after the caller lost access gets 404", async () => {
  const w = await plannedWorld();
  const rename = () => w.edit(w.mia, w.item, { name: "Renamed" }, "same");
  initiativeOf(await rename(), 200);
  await w.leave(w.miaId);
  const replay = await rename();
  refused(replay, "not-found");
  expect(replay.headers.has("Idempotency-Replayed")).toBe(false);
});

test("an owner who cannot own it gets 422, and a departed owner can stay", async () => {
  const w = await plannedWorld();
  const zoe = await person(w.workspace, "zoe");
  await createProject(w.workspace, zoe.credentials, "OPEN");
  const outsider = await addAgent(w.workspace, "outsider");
  for (const { id } of [zoe, outsider])
    refused(await w.edit(w.mia, w.item, { ownerId: id }), "actor-not-member");
  await w.leave(w.miaId);
  const sent = await w.edit(w.lou, w.item, { name: "Renamed" });
  expect(initiativeOf(sent, 200)).toMatchObject({
    name: "Renamed",
    ownerId: w.miaId,
    ownerNeedsReassignment: true,
  });
});

test.each([
  ["outcome-archived", "update outcome set archived_at = now() where id = $1"],
  [
    "initiative-withdrawn",
    "update initiative set withdrawn = true where home_outcome_id = $1",
  ],
] as const)("an edit gets 422 %s", async (problem, change) => {
  const w = await plannedWorld();
  await w.workspace.pool.query(change, [w.home]);
  const before = await w.now();
  refused(await w.edit(w.mia, w.item, { name: "Renamed" }), problem);
  expect(await w.now()).toEqual(before);
});

test("an edit equal to the stored values keeps the tag", async () => {
  const w = await plannedWorld();
  const { name, goal, ownerId, targetOn } = w.item;
  const sent = await w.edit(w.mia, w.item, { name, goal, ownerId, targetOn });
  expect(initiativeOf(sent, 200)).toEqual(w.item);
  expect(await w.now()).toEqual(w.item);
});
