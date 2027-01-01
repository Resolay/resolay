import { InitiativeList, RequiredWorkPage } from "@resolay/schema";
import { expect, test } from "vitest";
import { send } from "./client.ts";
import { addAgent, createProject } from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import { initiativeOf, planningWorld } from "./initiative-fixtures.ts";
import { act, person, refused, taskAction } from "./task-fixtures.ts";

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

test("in an archived project an initiative cannot be edited, withdrawn or reinstated", async () => {
  const w = await plannedWorld();
  const edits = [{ name: "Renamed" }, { withdrawn: true }];
  await w.projects.archive(w.home);
  for (const change of edits)
    refused(await w.edit(w.mia, w.item, change), "outcome-archived");
  expect(await w.now()).toEqual(w.item);
  await w.workspace.pool.query("update initiative set withdrawn = true");
  const sent = await w.edit(w.mia, w.item, { withdrawn: false });
  refused(sent, "outcome-archived");
});

test("an edit equal to the stored values keeps the tag", async () => {
  const w = await plannedWorld();
  const { name, goal, ownerId, targetOn } = w.item;
  const sent = await w.edit(w.mia, w.item, { name, goal, ownerId, targetOn });
  expect(initiativeOf(sent, 200)).toEqual(w.item);
  expect(await w.now()).toEqual(w.item);
});

test("a withdrawn initiative leaves the list, stays readable and accepts only its reinstatement", async () => {
  const w = await plannedWorld();
  const setTag = await w.setTag(w.mia);
  const listed = async (query = "") => {
    const path = `${w.path()}${query}`;
    const { body } = await send(w.workspace.app, "GET", path, { as: w.mia });
    const { data, etag } = InitiativeList.parse(body);
    expect(etag).toBe(setTag);
    return data;
  };
  const work = async () => {
    const path = `/api/v1/initiatives/${w.item.id}/tasks`;
    const { body } = await send(w.workspace.app, "GET", path, { as: w.mia });
    return RequiredWorkPage.parse(body);
  };
  const before = await work();
  const mixed = { withdrawn: true, name: "Renamed" };
  refused(await w.edit(w.mia, w.item, mixed), "validation");
  const withdraw = { withdrawn: true };
  const gone = initiativeOf(await w.edit(w.coder, w.item, withdraw), 200);
  expect(gone).toEqual({ ...w.item, withdrawn: true, etag: gone.etag });
  expect(gone.etag).not.toBe(w.item.etag);
  expect(await w.now()).toEqual(gone);
  expect(await listed()).toEqual([]);
  expect(await listed("?withdrawn=true")).toEqual([gone]);
  expect(await work()).toEqual(before);

  for (const change of [
    { name: "Renamed" },
    { goal: "Changed" },
    { ownerId: w.louId },
    { targetOn: "2027-04-30" },
    withdraw,
  ])
    refused(await w.edit(w.mia, gone, change), "initiative-withdrawn");
  const path = `/api/v1/initiatives/${w.item.id}/tasks/${w.tasks.mail}`;
  const task = await send(w.workspace.app, "GET", path, { as: w.mia });
  const exclude = await send(w.workspace.app, "PUT", path, {
    as: w.mia,
    body: { included: false },
    headers: {
      "Idempotency-Key": "exclude",
      "If-Match": task.headers.get("ETag") ?? "",
    },
  });
  refused(exclude, "initiative-withdrawn");

  await taskAction(w.workspace, w.lou, w.tasks.mail, "archive");
  expect((await work()).counts).not.toEqual(before.counts);
  await taskAction(w.workspace, w.lou, w.tasks.mail, "restore");

  const back = await w.edit(w.mia, gone, { withdrawn: false });
  const active = initiativeOf(back, 200);
  expect(active).toEqual({ ...w.item, etag: active.etag });
  expect(active.etag).not.toBe(gone.etag);
  expect(await listed()).toEqual([active]);
  expect(await listed("?withdrawn=true")).toEqual([]);
  expect(await work()).toEqual(before);

  const second = initiativeOf(await w.create(w.mia, setTag, "second"), 201);
  initiativeOf(await w.edit(w.mia, second, withdraw), 200);
  refused(await w.create(w.mia, setTag, "third"), "precondition-failed");
});

test.each([
  [{ withdrawn: true }, { name: "Renamed" }],
  [{ name: "Renamed" }, { withdrawn: true }],
])(
  "of %o and %o at once with the same tag the first wins",
  async (...changes) => {
    const w = await plannedWorld();
    const gate = await heldTransaction(w.workspace);
    await gate.query("select from outcome where id = $1 for update", [w.home]);
    const [first, second] = await runInLockOrder(
      w.workspace,
      gate,
      () => w.edit(w.mia, w.item, changes[0]),
      () => w.edit(w.coder, w.item, changes[1]),
    );
    const won = initiativeOf(first, 200);
    expect(won).toEqual({ ...w.item, ...changes[0], etag: won.etag });
    refused(second, "precondition-failed");
    expect(await w.now()).toEqual(won);
  },
);
