import { page, TaskTemplate } from "@resolay/schema";
import { expect, test } from "vitest";
import { send } from "./client.ts";
import {
  changeVisibility,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import { person } from "./task-fixtures.ts";

test("a team's templates follow membership, versions and the last available place", async () => {
  const workspace = await setUpWorkspace();
  const { admin, app } = workspace;
  const team = await createProject(workspace, admin, "BAY");
  const { id, credentials } = await person(workspace, "sky");

  const path = "/api/v1/templates";
  const create = (name: string, fields = {}, as = admin) =>
    send(app, "POST", path, { as, body: { name, teamId: team.id, ...fields } });
  const list = () => send(app, "GET", `${path}?team=BAY`, { as: credentials });
  const saved = await create("  Sample ");
  expect(saved.status, saved.text).toBe(201);
  expect(saved.headers.get("ETag")).toBe('"1"');
  const first = TaskTemplate.parse(saved.body);
  expect(first).toMatchObject({
    name: "Sample",
    title: "",
    description: "",
    version: 1,
  });
  const item = `${path}/${first.id}`;
  const headers = { "If-Match": '"1"' };
  const edit = (as = admin) =>
    send(app, "PATCH", item, {
      as,
      headers,
      body: { description: "Inspect the spool." },
    });
  await changeVisibility(workspace, admin, "BAY", "public");
  expect((await list()).status).toBe(200);
  expect((await create("Public", {}, credentials)).status).toBe(404);
  expect((await edit(credentials)).status).toBe(404);
  expect((await send(app, "DELETE", item, { as: credentials })).status).toBe(
    404,
  );
  await changeVisibility(workspace, admin, "BAY", "private");
  expect((await list()).status).toBe(404);
  expect((await edit(credentials)).status).toBe(404);
  expect((await create("Sample", {}, credentials)).status).toBe(404);
  await setMember(workspace, team.key, id, "admin");
  expect((await list()).body).toEqual({ data: [first], nextCursor: null });
  const changed = await edit(credentials);
  expect(changed.headers.get("ETag")).toBe('"2"');
  expect(changed.body).toEqual({
    ...first,
    description: "Inspect the spool.",
    version: 2,
  });
  await setMember(workspace, team.key, id);
  expect((await edit(credentials)).status).toBe(403);
  expect((await create("Another", {}, credentials)).status).toBe(403);
  expect((await send(app, "DELETE", item, { as: credentials })).status).toBe(
    403,
  );
  expect((await edit()).status).toBe(412);
  expect((await send(app, "DELETE", item, { as: admin, headers })).status).toBe(
    412,
  );
  expect((await create("Sample")).status).toBe(409);
  for (const fields of [
    { title: "x".repeat(501) },
    { description: "x".repeat(10_001) },
    { labelIds: [] },
    { assigneeId: null },
    { statusId: null },
  ])
    expect((await create("Other", fields)).status).toBe(400);
  const description = "x".repeat(10_000);
  expect((await create("apple", { description })).status).toBe(201);
  expect((await create("Zebra")).status).toBe(201);
  const sorted = page(TaskTemplate).parse((await list()).body).data;
  expect(sorted.map((t) => t.name)).toEqual(["apple", "Sample", "Zebra"]);
  expect(sorted[0]?.description).toBe(description);
  expect((await create("Proof \uFFFD")).status).toBe(201);
  const body = { name: "Proof \uD800" };
  expect((await create(body.name)).status).toBe(409);
  expect((await send(app, "PATCH", item, { as: admin, body })).status).toBe(
    409,
  );
  for (let n = 4; n < 49; n++)
    expect((await create(String(n))).status).toBe(201);
  const gate = await heldTransaction(workspace);
  await gate.query("LOCK TABLE task_template IN SHARE MODE");
  const last = await runInLockOrder(
    workspace,
    gate,
    () => create("Left"),
    () => create("Right"),
  );
  expect(last.map((r) => r.status).sort()).toEqual([201, 400]);
  expect(page(TaskTemplate).parse((await list()).body).data).toHaveLength(50);
  expect(
    (
      await send(app, "DELETE", item, {
        as: admin,
        headers: { "If-Match": '"2"' },
      })
    ).status,
  ).toBe(204);
  expect((await create("Sample")).status).toBe(201);
});
