import { expect, test } from "vitest";
import { appFor } from "./client.ts";
import { createProject, setMember, setUpWorkspace } from "./fixtures.ts";
import { listed, outcomes, result } from "./outcome-fixtures.ts";
import {
  newTask,
  patchTask,
  person,
  statusIdOf,
  taskAction,
} from "./task-fixtures.ts";

test("project health counts overdue, blocked, and recently finished tasks by visibility and time zone", async () => {
  let current = new Date("2026-12-29T16:00:00Z");
  const base = await setUpWorkspace();
  const workspace = { ...base, app: appFor(base, { now: () => current }) };
  const { admin } = workspace;
  const lead = await createProject(workspace, admin, "ENG");
  const hidden = await createProject(workspace, admin, "SEC");
  const viewer = await person(workspace, "viewer");
  await setMember(workspace, lead.key, viewer.id);

  const adminApi = outcomes(workspace, admin);
  const viewerApi = outcomes(workspace, viewer.credentials);
  const project = result(
    await adminApi.create({
      name: "Cutover",
      leadTeamId: lead.id,
      teamIds: [hidden.id],
    }),
    201,
  );

  const todoLead = await statusIdOf(workspace, lead.key, "unstarted");
  const doneLead = await statusIdOf(workspace, lead.key, "completed");
  const canceledLead = await statusIdOf(workspace, lead.key, "canceled");
  const todoHidden = await statusIdOf(workspace, hidden.key, "unstarted");

  const pastDue = await newTask(workspace, admin, {
    projectId: lead.id,
    title: "Past due",
    outcomeId: project.id,
    statusId: todoLead,
    dueOn: "2026-12-28",
  });
  await newTask(workspace, admin, {
    projectId: lead.id,
    title: "Due today UTC",
    outcomeId: project.id,
    statusId: todoLead,
    dueOn: "2026-12-29",
  });
  const archivedLate = await newTask(workspace, admin, {
    projectId: lead.id,
    title: "Archived late",
    outcomeId: project.id,
    statusId: todoLead,
    dueOn: "2026-12-20",
  });
  await taskAction(workspace, admin, archivedLate.id, "archive");
  await newTask(workspace, admin, {
    projectId: lead.id,
    title: "Canceled late",
    outcomeId: project.id,
    statusId: canceledLead,
    dueOn: "2026-12-20",
  });
  await newTask(workspace, admin, {
    projectId: lead.id,
    title: "Blocked task",
    outcomeId: project.id,
    statusId: todoLead,
    blockedBy: [pastDue.identifier],
  });
  await newTask(workspace, admin, {
    projectId: hidden.id,
    title: "Hidden late and blocked",
    outcomeId: project.id,
    statusId: todoHidden,
    dueOn: "2026-12-20",
    blockedBy: [pastDue.identifier],
  });

  current = new Date("2026-12-20T12:00:00Z");
  const oldDone = await newTask(workspace, admin, {
    projectId: lead.id,
    title: "Old done",
    outcomeId: project.id,
    statusId: todoLead,
  });
  await patchTask(workspace, admin, oldDone.id, { statusId: doneLead });
  await workspace.pool.query(
    "UPDATE task SET completed_at = '2026-12-20T12:00:00Z' WHERE id = $1",
    [oldDone.id],
  );

  const recentDone = await newTask(workspace, admin, {
    projectId: lead.id,
    title: "Recent done",
    outcomeId: project.id,
    statusId: todoLead,
    dueOn: "2026-12-20",
  });
  await patchTask(workspace, admin, recentDone.id, { statusId: doneLead });
  await workspace.pool.query(
    "UPDATE task SET completed_at = '2026-12-25T12:00:00Z' WHERE id = $1",
    [recentDone.id],
  );

  current = new Date("2026-12-29T16:00:00Z");

  const utc = result(await viewerApi.get(`${project.id}?timeZone=UTC`));
  expect(utc).toMatchObject({
    overdueCount: 1,
    blockedCount: 1,
    completedLast7Days: 1,
  });

  const tokyo = result(
    await viewerApi.get(`${project.id}?timeZone=Asia/Tokyo`),
  );
  expect(tokyo).toMatchObject({
    overdueCount: 2,
    blockedCount: 1,
    completedLast7Days: 1,
  });

  const listTokyo = listed(await viewerApi.list("?timeZone=Asia/Tokyo")).data;
  expect(listTokyo[0]).toMatchObject({
    id: project.id,
    overdueCount: 2,
    blockedCount: 1,
    completedLast7Days: 1,
  });

  const adminUtc = result(await adminApi.get(`${project.id}?timeZone=UTC`));
  expect(adminUtc).toMatchObject({
    overdueCount: 2,
    blockedCount: 2,
    completedLast7Days: 1,
  });
});
