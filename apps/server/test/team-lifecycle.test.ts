import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ChatTarget,
  DeletedTeam,
  Label,
  page,
  SavedView,
  TeamDeletionPreview,
  TeamDeletionReceipt,
  ViewPreferences,
} from "@resolay/schema";
import pg from "pg";
import { expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { purgeDueTeams } from "../src/db/team-purge.ts";
import { fanOut, startDispatcher } from "../src/events/dispatcher.ts";
import { stubAccessDns, validBodies } from "./access-contract.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import {
  appFor,
  type Credentials,
  dispatcherFor,
  listen,
  type Sent,
  send,
} from "./client.ts";
import { createTestPool } from "./database.ts";
import { holdDispatcherPoll } from "./dispatcher-poll.ts";
import {
  addAgent,
  addUser,
  adminId,
  agentToken,
  changeVisibility,
  createProject,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  holdQuery,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { outcomes, listed as projects, result } from "./outcome-fixtures.ts";
import { startReceiver } from "./receiver.ts";
import {
  act,
  commentOn,
  inboxOf,
  lastSeq,
  link,
  listTasks,
  newTask,
  patchTask,
  person,
  postTask,
  readTask,
  refused,
  written,
} from "./task-fixtures.ts";

async function setup(existing?: Workspace) {
  const workspace = existing ?? (await setUpWorkspace());
  const { admin, app, pool } = workspace;
  const team = await createProject(workspace, admin, existing ? "OPS" : "ENG");
  const { id, key } = team;
  const list = (as = admin) =>
    send(app, "GET", "/api/v1/deleted-teams", { as });
  const preview = async (as = admin) =>
    TeamDeletionPreview.parse(
      (await send(app, "GET", `/api/v1/teams/${key}/deletion-preview`, { as }))
        .body,
    );
  const write = (
    path: string,
    body: object,
    as: Credentials,
    request: string | null,
  ) =>
    send(app, "POST", `/api/v1/${path}`, {
      as,
      body,
      headers: request ? { "Idempotency-Key": request } : {},
    });
  const remove = (
    token: string,
    as = admin,
    request: string | null = randomUUID(),
    typed: string = key,
  ) => write(`teams/${key}/delete`, { key: typed, token }, as, request);
  const restore = (
    generation = 1,
    as = admin,
    request: string | null = randomUUID(),
  ) => write(`deleted-teams/${id}/restore`, { generation }, as, request);
  const purge = () => purgeDueTeams(database(pool));
  const due = () =>
    pool.query(
      "update project set deleted_at=now()-interval '720 hours',deletion_deadline=now() where id=$1",
      [id],
    );
  return {
    workspace,
    team,
    id,
    key,
    list,
    preview,
    remove,
    restore,
    purge,
    due,
    admin,
    app,
    pool,
  };
}

function receipt(sent: Sent) {
  expect(sent.status, sent.text).toBe(200);
  return TeamDeletionReceipt.parse(sent.body);
}

function listed(sent: Sent) {
  expect(sent.status, sent.text).toBe(200);
  expect(sent.headers.get("cache-control")).toBe("no-store");
  return page(DeletedTeam).parse(sent.body).data;
}

test("a lost answer replays only for the same manager and each change has one event and audit entry", async () => {
  const {
    workspace,
    team,
    id,
    key,
    preview,
    remove,
    restore,
    list,
    pool,
    app,
    admin,
  } = await setup();
  const owner = await person(workspace, "manager");
  await setMember(workspace, key, owner.id, "admin");
  await pool.query(
    "delete from project_member where project_id=$1 and actor_id<>$2",
    [id, owner.id],
  );
  const as = owner.credentials;
  const { token } = await preview(as);
  const deleting = () => remove(token, as, "delete");
  const restoring = () => restore(1, as, "restore");
  refused(await remove(token, as, null), "validation");
  refused(await restore(1, as, null), "validation");
  refused(await remove(token, as, "wrong", "OPS"), "team-changed");
  refused(await remove(token, admin), "not-found");
  const first = receipt(await deleting());
  expect(first).toMatchObject({ teamId: id, generation: 1 });
  const replay = await deleting();
  expect(receipt(replay)).toEqual(first);
  expect(replay.headers.get("idempotency-replayed")).toBe("true");
  refused(await remove("other", as, "delete"), "idempotency-key-reused");
  refused(await remove(token, admin, "delete"), "not-found");
  refused(await send(app, "GET", "/api/v1/teams/ENG", { as }), "not-found");
  const [row] = listed(await list(as));
  expect(row).toMatchObject({
    id,
    key,
    name: team.name,
    visibility: "private",
    generation: 1,
    deletionDeadline: first.deletionDeadline,
  });
  expect(
    Date.parse(first.deletionDeadline) - Date.parse(row?.deletedAt ?? ""),
  ).toBe(720 * 3600000);
  const head = await lastSeq(workspace);
  const gate = await heldTransaction(workspace);
  await gate.query("update event_log_head set last_seq=last_seq+1");
  const pending = restoring();
  settledBeforeTeardown(pending);
  await untilWaitingOnALock(workspace, {
    waiters: [pending],
    blockedBy: gate.pid,
  });
  await gate.end("COMMIT");
  const second = receipt(await pending);
  expect(second).toEqual({ ...first, generation: 2 });
  expect(receipt(await restoring())).toEqual(second);
  expect(listed(await list(as))).toEqual([]);
  expect(
    (
      await pool.query(
        "select skip_delivery_through_seq::int as cutoff from project where id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ cutoff: head + 1 }]);
  expect(
    (
      await pool.query(
        "select type from event where project_id=$1 and type in ('project.deleted','project.restored') order by seq",
        [id],
      )
    ).rows,
  ).toEqual([{ type: "project.deleted" }, { type: "project.restored" }]);
  expect(
    (
      await pool.query(
        "select action from auth_audit where detail->>'teamId'=$1 order by at",
        [id],
      )
    ).rows,
  ).toEqual([{ action: "teamDelete" }, { action: "teamRestore" }]);
  refused(await remove(token, as), "team-changed");
  await setMember(workspace, key, owner.id, "member", as);
  for (const retry of [deleting, restoring])
    refused(await retry(), "forbidden");
  await pool.query("delete from project_member where project_id=$1", [id]);
  for (const retry of [deleting, restoring])
    refused(await retry(), "not-found");
});

test.each(["private", "public"] as const)(
  "only managers with browser sessions can change or list a %s team",
  async (visibility) => {
    const { workspace, key, id, remove, restore, list, pool, admin } =
      await setup();
    if (visibility === "public")
      await changeVisibility(workspace, admin, key, visibility);
    const owner = await addUser(workspace, "owner", "admin");
    const manager = await person(workspace, "manager");
    const joined = await adminWhoIsNotAnOwner(workspace, "joined");
    const outside = await adminWhoIsNotAnOwner(workspace, "outside");
    const member = await person(workspace, "member");
    const visitor = await person(workspace, "visitor");
    const bot = await addAgent(workspace, "bot");
    const robot = await agentToken(workspace, bot);
    await setMember(workspace, key, manager.id, "admin");
    await setMember(workspace, key, member.id);
    await setMember(workspace, key, joined.id);
    await setMember(workspace, key, bot.id, "admin");
    const hidden = visibility === "private" ? 404 : 403;
    for (const [who, status] of [
      [owner, hidden],
      [manager, 409],
      [joined, 409],
      [member, 403],
      [outside, hidden],
      [visitor, hidden],
    ] as const) {
      const { credentials, id: actorId } = who;
      const tokens = [
        await personalToken(workspace, credentials, ["read", "tasks:write"]),
        await oauthToken(workspace, actorId),
        robot,
      ];
      expect((await remove("stale", credentials)).status).toBe(status);
      for (const token of tokens)
        refused(await remove("stale", token), "session-required");
      await pool.query(
        "update project set deleted_at=now(), deletion_deadline=now()+interval '720 hours',deletion_generation=1 where id=$1",
        [id],
      );
      expect(listed(await list(credentials)).map((row) => row.id)).toEqual(
        status === 409 ? [id] : [],
      );
      expect((await restore(0, credentials)).status).toBe(status);
      for (const token of tokens) {
        refused(await restore(1, token), "session-required");
        refused(await list(token), "session-required");
      }
      if (who === visitor) break;
      await pool.query(
        "update project set deleted_at=null,deletion_deadline=null where id=$1",
        [id],
      );
    }
    await pool.query(
      "delete from project_member where project_id=$1 and actor_id=$2",
      [id, manager.id],
    );
    await pool.query("update actor set deactivated_at=now() where id=$1", [
      joined.id,
    ]);
    const head = await lastSeq(workspace);
    receipt(await restore(1, admin));
    expect(
      (
        await pool.query(
          "select data from event where seq>$1 and type='agent.project_access_changed' and subject_id=$2",
          [head, bot.id],
        )
      ).rows,
    ).toEqual([{ data: { addedProjectIds: [id], removedProjectIds: [] } }]);
    expect(
      (
        await pool.query(
          "select from project_member join actor on actor_id=id where project_id=$1 and actor_id in ($2,$3) and deactivated_at is null",
          [id, manager.id, joined.id],
        )
      ).rowCount,
    ).toBe(0);
  },
  30000,
);

test("resetting shared view settings to defaults allows deletion and cleanup", async () => {
  const { app, admin, key, id, pool, preview, remove, due, purge } =
    await setup();
  const saved = await send(app, "POST", "/api/v1/view-preferences", {
    as: admin,
    body: {
      team: key,
      type: "workspace",
      viewType: "allTasks",
      preferences: { layout: "board" },
    },
  });
  expect(saved.status, saved.text).toBe(201);
  const path = `/api/v1/view-preferences/${ViewPreferences.parse(saved.body).id}`;
  const reset = await send(app, "PATCH", path, {
    as: admin,
    body: { preferences: {} },
  });
  expect(reset.status, reset.text).toBe(200);
  expect(ViewPreferences.parse(reset.body).preferences).toEqual({});
  refused(await send(app, "DELETE", path, { as: admin }), "forbidden");
  receipt(await remove((await preview()).token));
  await due();
  await purge();
  expect(
    (await pool.query("select from view_preferences where project_id=$1", [id]))
      .rowCount,
  ).toBe(0);
});

test("a former member's personal view survives restore and is removed at the deadline", async () => {
  const {
    workspace,
    app,
    admin,
    key,
    id,
    pool,
    preview,
    remove,
    restore,
    due,
    purge,
  } = await setup();
  const member = await person(workspace, "reader");
  const as = member.credentials;
  await setMember(workspace, key, member.id);
  const saved = await send(app, "POST", "/api/v1/views", {
    as,
    body: { teamId: id, name: "Personal", shared: false },
  });
  expect(saved.status, saved.text).toBe(201);
  const view = SavedView.parse(saved.body);
  await act(
    workspace,
    as,
    "DELETE",
    `/api/v1/teams/${key}/members/${member.id}`,
  );
  for (const caller of [admin, as])
    refused(
      await send(app, "DELETE", `/api/v1/views/${view.id}`, { as: caller }),
      "not-found",
    );
  const count = async () =>
    (await pool.query("select from saved_view where id=$1", [view.id]))
      .rowCount;
  const current = await preview();
  expect(current.counts.sharedViews).toBe(0);
  receipt(await remove(current.token));
  receipt(await restore());
  expect(await count()).toBe(1);
  receipt(await remove((await preview()).token));
  await due();
  await purge();
  expect(await count()).toBe(0);
});

test("shared views, settings, statuses, labels, groups, rules and moved tasks allow deletion", async () => {
  const { id, workspace, app, admin, pool, preview, remove } = await setup();
  expect((await preview()).reasons).toEqual([]);
  const other = await createProject(workspace, admin, "OPS");
  const task = await newTask(workspace, admin, { teamId: id, title: "Moved" });
  written(await patchTask(workspace, admin, task.id, { teamId: other.id }));
  const post = (path: string, body: object) =>
    send(app, "POST", `/api/v1/${path}`, { as: admin, body });
  expect(
    (await post("views", { teamId: id, name: "Shared view", shared: true }))
      .status,
  ).toBe(201);
  await pool.query("update project set agent_guidance='Custom' where id=$1", [
    id,
  ]);
  await pool.query(
    "update status set position=position+1 where project_id=$1",
    [id],
  );
  await pool.query(
    "insert into label(project_id,name,color) values ($1,'Issue','#123456')",
    [id],
  );
  await pool.query(
    "insert into label_group(project_id,name) values ($1,'Category')",
    [id],
  );
  await pool.query(
    "insert into team_pull_request_status(project_id,stage) values ($1,'draft')",
    [id],
  );
  const owner = await adminId(workspace);
  await pool.query(
    "insert into chat_integration(target,url,url_hint,project_id,created_by_id,fanout_seq) values ($1,''::bytea,'Hidden channel',$2,$3,0)",
    [ChatTarget.options[0], id, owner],
  );
  await pool.query(
    "insert into task_template(team_id,name,title,description) values ($1,'Hidden template','Task','')",
    [id],
  );
  expect(
    (
      await post("outcomes", {
        name: "Launch",
        leadTeamId: other.id,
        teamIds: [id, other.id],
      })
    ).status,
  ).toBe(201);
  const current = await preview();
  expect(current.reasons).toEqual([]);
  receipt(await remove(current.token));
});

test.each([
  "shared lead",
  "archived shared lead",
  "parent",
  "dependency",
  "hidden dependency",
])("%s alone prevents deletion", async (kind) => {
  const { workspace, admin, id, key, preview, remove } = await setup();
  const manager = await person(workspace, "manager");
  await setMember(workspace, key, manager.id, "admin");
  const lead = kind.endsWith("lead");
  const other = await createProject(workspace, admin, "OPS");
  if (lead) {
    const api = outcomes(workspace, admin);
    const item = result(
      await api.create({ name: "Launch", leadTeamId: id, teamIds: [other.id] }),
      201,
    );
    if (kind === "archived shared lead") result(await api.archive(item.id));
  } else {
    const inside = await newTask(workspace, admin, {
      teamId: id,
      title: "Inside",
    });
    const outside = await newTask(workspace, admin, {
      teamId: other.id,
      title: "Outside",
    });
    if (kind === "parent")
      written(
        await patchTask(workspace, admin, outside.id, { parentId: inside.id }),
      );
    else
      expect((await link(workspace, admin, outside.id, inside.id)).status).toBe(
        201,
      );
  }
  const as = kind === "hidden dependency" ? manager.credentials : admin;
  const current = await preview(as);
  const reasons = [lead ? "ledProjects" : "taskLinks"];
  expect(current.reasons).toEqual(reasons);
  const answer = await remove(current.token, as);
  expect(refused(answer, "team-not-empty")).toMatchObject({
    blockers: reasons,
    preview: { reasons },
  });
  if (kind === "hidden dependency")
    expect(answer.text).not.toContain("Outside");
});

test("a deleted participant still blocks the lead team until removed", async () => {
  const { workspace, admin, id, key, preview, remove } = await setup();
  const other = await setup(workspace);
  const manager = await person(workspace, "manager");
  await setMember(workspace, key, manager.id, "admin");
  const api = outcomes(workspace, admin);
  const item = result(
    await api.create({ name: "Garden", leadTeamId: id, teamIds: [other.id] }),
    201,
  );
  const as = manager.credentials;
  const active = await preview(as);
  expect(active.blockers.ledProjects).toEqual([
    { id: item.id, name: item.name, archived: false, otherTeamsDeleted: false },
  ]);
  expect(JSON.stringify(active)).not.toContain(other.id);
  receipt(await other.remove((await other.preview()).token));
  const blocked = await preview(as);
  expect(blocked.blockers).toEqual(active.blockers);
  expect(listed(await other.list(as))).toEqual([]);
  expect((await preview()).blockers.ledProjects).toEqual([
    { id: item.id, name: item.name, archived: false, otherTeamsDeleted: true },
  ]);
  const answer = await remove(blocked.token, as);
  refused(answer, "team-not-empty");
  expect(answer.text).not.toContain(other.team.name);
  expect(answer.text).not.toContain(other.id);
  receipt(await other.restore());
  result(await api.edit(item.id, { teamIds: [id] }));
  receipt(await other.remove((await other.preview()).token));
  receipt(await remove((await preview(as)).token, as));
});

test("an expired participant blocks deletion without suggesting a restore", async () => {
  const { workspace, admin, id, preview } = await setup();
  const other = await setup(workspace);
  result(
    await outcomes(workspace, admin).create({
      name: "Garden",
      leadTeamId: id,
      teamIds: [other.id],
    }),
    201,
  );
  receipt(await other.remove((await other.preview()).token));
  expect((await preview()).blockers.ledProjects[0]?.otherTeamsDeleted).toBe(
    true,
  );
  await other.due();
  expect(listed(await other.list())).toEqual([]);
  expect((await preview()).blockers.ledProjects).toMatchObject([
    { otherTeamsDeleted: false },
  ]);
});

test("replacing a project with the same counts requires a fresh preview", async () => {
  const { workspace, admin, id, preview, remove } = await setup();
  const other = await createProject(workspace, admin, "OPS");
  const api = outcomes(workspace, admin);
  const input = { name: "Launch", leadTeamId: id };
  const item = result(await api.create(input), 201);
  const before = await preview();
  result(
    await api.edit(item.id, { leadTeamId: other.id, teamIds: [other.id] }),
  );
  const replacement = result(await api.create(input), 201);
  const conflict = refused(await remove(before.token), "team-changed");
  const fresh = TeamDeletionPreview.parse(conflict.preview);
  expect(before.projectsToDelete).toEqual([
    { id: item.id, name: item.name, archived: false },
  ]);
  expect(fresh.projectsToDelete).toEqual([
    { id: replacement.id, name: replacement.name, archived: false },
  ]);
  expect(fresh.counts).toEqual(before.counts);
  expect(fresh.reasons).toEqual([]);
  receipt(await remove(fresh.token));
});

test("active and archived projects follow their only team through restore and purge", async () => {
  const {
    workspace,
    app,
    pool,
    admin,
    id,
    key,
    preview,
    remove,
    list,
    restore,
    due,
    purge,
  } = await setup();
  const member = await person(workspace, "reader");
  await setMember(workspace, key, member.id);
  const api = outcomes(workspace, admin);
  const other = await createProject(workspace, admin, "OPS");
  const outside = result(
    await api.create({ name: "Outside", leadTeamId: other.id }),
    201,
  );
  const input = {
    leadTeamId: id,
    leadId: member.id,
    description: "Plant bulbs",
    state: "started",
    startOn: "2026-01-01",
    targetOn: "2026-04-01",
  };
  const active = result(await api.create({ ...input, name: "Garden" }), 201);
  const archived = result(await api.create({ ...input, name: "Park" }), 201);
  const updates = (id: string) => `/api/v1/outcomes/${id}/updates`;
  for (const item of [active, archived]) {
    const posted = await send(app, "POST", updates(item.id), {
      as: member.credentials,
      body: { health: "onTrack", body: item.name },
    });
    expect(posted.status, posted.text).toBe(201);
    await newTask(workspace, admin, {
      teamId: id,
      title: `Plant ${item.name}`,
      outcomeId: item.id,
    });
  }
  result(await api.archive(archived.id));
  const favorites = "/api/v1/favorites";
  const pin = (as: Credentials, target: string) =>
    send(app, "POST", favorites, { as, body: { type: "outcome", id: target } });
  expect((await pin(member.credentials, active.id)).status).toBe(201);
  const rows = async () => ({
    updates: (await pool.query("select * from outcome_update order by id"))
      .rows,
    projects: (await pool.query("select * from outcome order by id")).rows,
    teams: (
      await pool.query("select * from outcome_team order by outcome_id,team_id")
    ).rows,
    favorites: (await pool.query("select * from favorite order by id")).rows,
    tasks: (await pool.query("select id,outcome_id from task order by id"))
      .rows,
  });
  const before = await rows();
  const visible = async () => {
    for (const item of [active, archived]) {
      const feed = await send(app, "GET", updates(item.id), {
        as: member.credentials,
      });
      expect(feed.body).toMatchObject({
        data: [{ body: item.name, authorId: member.id }],
      });
    }
    expect(result(await api.get(active.id)).name).toBe(active.name);
    expect(result(await api.get(archived.id)).archivedAt).not.toBeNull();
    expect((await listTasks(workspace, admin, "q=Plant")).data).toHaveLength(2);
    expect(
      (await send(app, "GET", favorites, { as: member.credentials })).text,
    ).toContain(active.id);
  };
  await visible();
  const current = await preview();
  expect(current.counts.ledProjects).toBe(2);
  receipt(await remove(current.token));
  expect(listed(await list())).toMatchObject([{ id, ledProjects: 2 }]);
  for (const as of [admin, member.credentials]) {
    const reader = outcomes(workspace, as);
    expect(projects(await reader.list()).data.map((item) => item.id)).toEqual(
      as === admin ? [outside.id] : [],
    );
    expect(projects(await reader.list("?archived=true")).data).toEqual([]);
    expect((await listTasks(workspace, as, "q=Plant")).data).toEqual([]);
    expect((await send(app, "GET", favorites, { as })).body).toMatchObject({
      data: [],
    });
    for (const item of [active, archived]) {
      refused(await send(app, "GET", updates(item.id), { as }), "not-found");
      refused(await reader.get(item.id), "not-found");
      refused(await reader.edit(item.id, { name: "Change" }), "not-found");
      refused(await reader.archive(item.id), "not-found");
      refused(await reader.restore(item.id), "not-found");
      refused(await pin(as, item.id), "not-found");
      refused(
        await send(app, "GET", `/api/v1/tasks?outcome=${item.id}`, { as }),
        "not-found",
      );
      refused(
        await postTask(workspace, as, {
          teamId: id,
          title: "Plant",
          outcomeId: item.id,
        }),
        "not-found",
      );
    }
  }
  receipt(await restore());
  expect(await rows()).toEqual(before);
  await visible();
  receipt(await remove((await preview()).token));
  await due();
  let parts = 0;
  await purgeDueTeams(database(pool), async () => ++parts < 2);
  expect(await rows()).toEqual({ ...before, tasks: [] });
  await purge();
  expect(await rows()).toEqual({
    projects: before.projects.filter((row) => row.id === outside.id),
    teams: before.teams.filter((row) => row.outcome_id === outside.id),
    updates: [],
    favorites: [],
    tasks: [],
  });
});

test.each(["add", "remove"])(
  "deletion serializes both ways with a participant %s",
  async (kind) => {
    for (const first of [true, false]) {
      const { workspace, admin, id, preview, remove } = await setup();
      const other = await createProject(workspace, admin, "OPS");
      const api = outcomes(workspace, admin);
      const adding = kind === "add";
      const item = result(
        await api.create({
          name: "Garden",
          leadTeamId: id,
          teamIds: adding ? [] : [other.id],
        }),
        201,
      );
      const { token } = await preview();
      const deleting = () => remove(token);
      const edit = () =>
        api.edit(item.id, { teamIds: adding ? [id, other.id] : [id] });
      const [winner, loser] = await ordered(
        workspace,
        id,
        first ? deleting : edit,
        first ? edit : deleting,
      );
      if (first && adding) {
        receipt(winner);
        refused(loser, "not-found");
      } else if (first) {
        refused(winner, "team-not-empty");
        result(loser);
      } else {
        result(winner);
        const conflict = refused(loser, "team-changed");
        const fresh = TeamDeletionPreview.parse(conflict.preview);
        expect(fresh.reasons).toEqual(adding ? ["ledProjects"] : []);
        if (!adding) receipt(await remove(fresh.token));
      }
    }
  },
);

async function ordered(
  workspace: Workspace,
  id: string,
  first: () => Promise<Sent>,
  second: () => Promise<Sent>,
) {
  const gate = await heldTransaction(workspace);
  await gate.query("select from project where id=$1 for update", [id]);
  return runInLockOrder(workspace, gate, first, second);
}

test.each([
  "task",
  "join",
  "project",
  "webhook",
  "view",
  "move",
  "out",
  "parent",
  "dependency",
  "comment",
  "delete",
])(
  "deletion serializes both ways with a concurrent %s",
  async (kind) => {
    stubAccessDns();
    for (const first of [true, false]) {
      const { workspace, app, id, admin, key, preview, remove, restore, pool } =
        await setup();
      const source = await createProject(workspace, admin, "SRC");
      const task = await newTask(workspace, admin, {
        teamId: source.id,
        title: "Moved",
      });
      const inside = await newTask(workspace, admin, {
        teamId: id,
        title: "Inside",
      });
      const api = outcomes(workspace, admin);
      const shared = result(
        await api.create({
          name: "Shared",
          leadTeamId: source.id,
          teamIds: [id],
        }),
        201,
      );
      const guest = await person(workspace, "guest");
      await changeVisibility(workspace, admin, key, "public");
      const { token } = await preview();
      const deleting = () => remove(token);
      const write = () => {
        switch (kind) {
          case "task":
            return postTask(workspace, admin, { title: "Task", teamId: id });
          case "join":
            return send(app, "POST", "/api/v1/teams/ENG/join", {
              as: guest.credentials,
            });
          case "project":
            return api.edit(shared.id, { leadTeamId: id });
          case "out":
            return patchTask(workspace, admin, inside.id, {
              teamId: source.id,
            });
          case "parent":
            return patchTask(workspace, admin, task.id, {
              parentId: inside.id,
            });
          case "dependency":
            return link(workspace, admin, task.id, inside.id);
          case "comment":
            return send(app, "POST", `/api/v1/tasks/${inside.id}/comments`, {
              as: admin,
              body: { body: "Note" },
            });
          case "webhook":
            return send(app, "POST", "/api/v1/webhooks", {
              as: admin,
              body: {
                url: validBodies.createWebhook.url,
                resource: "team",
                teamId: id,
              },
            });
          case "view":
            return send(app, "POST", "/api/v1/views", {
              as: admin,
              body: { name: "View", teamId: id, shared: true },
            });
          case "move":
            return patchTask(workspace, admin, task.id, { teamId: id });
          default:
            return deleting();
        }
      };
      const [winner, loser] = await ordered(
        workspace,
        id,
        first ? deleting : write,
        first ? write : deleting,
      );
      expect(winner.status, winner.text).toBeLessThan(300);
      if (first || kind === "delete") {
        expect(loser.status, loser.text).toBe(404);
        expect(
          (
            await pool.query(
              "select from event where type='project.deleted' and project_id=$1",
              [id],
            )
          ).rowCount,
        ).toBe(1);
      } else if (["project", "parent", "dependency"].includes(kind)) {
        const reasons = [kind === "project" ? "ledProjects" : "taskLinks"];
        expect(refused(loser, "team-changed")).toMatchObject({
          blockers: reasons,
          preview: { reasons },
        });
        expect((await preview()).reasons).toEqual(reasons);
        continue;
      } else receipt(loser);
      receipt(await restore());
      const { counts, reasons } = await preview();
      expect(reasons).toEqual([]);
      const stored = (operation: string) =>
        Number(!first && kind === operation);
      expect(counts).toMatchObject({
        openTasks: 1 + stored("task") + stored("move") - stored("out"),
        people: 1 + stored("join"),
        comments: stored("comment"),
        webhooks: stored("webhook"),
        sharedViews: stored("view"),
        sharedProjects: 1,
      });
      expect(
        (await pool.query("select project_id from task where id=$1", [task.id]))
          .rows,
      ).toEqual([{ project_id: stored("move") ? id : source.id }]);
    }
  },
  30000,
);

test("deletion checks the current preview and rights again after waiting", async () => {
  const { workspace, id, key, pool, preview, remove } = await setup();
  const manager = await person(workspace, "manager");
  await setMember(workspace, key, manager.id, "admin");
  await pool.query(
    "delete from project_member where project_id=$1 and actor_id<>$2",
    [id, manager.id],
  );
  const as = manager.credentials;
  const { token } = await preview(as);
  for (const rename of [true, false]) {
    const gate = await heldTransaction(workspace);
    await gate.query("update project set name='Changed' where id=$1", [id]);
    if (!rename)
      await gate.query(
        "update project_member set role='member' where project_id=$1",
        [id],
      );
    const pending = remove(token, as);
    settledBeforeTeardown(pending);
    await untilWaitingOnALock(workspace, {
      waiters: [pending],
      blockedBy: gate.pid,
    });
    await gate.end("COMMIT");
    const answer = await pending;
    if (rename)
      expect(
        TeamDeletionPreview.parse(refused(answer, "team-changed").preview).team
          .name,
      ).toBe("Changed");
    else refused(answer, "forbidden");
  }
});

test("the locked generation wins against a stale restore in either order", async () => {
  for (const first of [true, false]) {
    const { workspace, id, preview, remove, restore } = await setup();
    receipt(await remove((await preview()).token));
    receipt(await restore());
    expect(receipt(await remove((await preview()).token)).generation).toBe(3);
    const [a, b] = await ordered(
      workspace,
      id,
      () => restore(first ? 3 : 1),
      () => restore(first ? 1 : 3),
    );
    expect(receipt(first ? a : b).generation).toBe(4);
    refused(first ? b : a, "team-changed");
  }
});

test("the database checks the deadline after the team lock, including the final millisecond", async () => {
  const { workspace, pool, id, preview, remove, admin } = await setup();
  receipt(await remove((await preview()).token));
  await pool.query(`create function public.clock_timestamp() returns timestamptz language sql as
    $$ select '2040-01-01T00:00:00Z'::timestamptz $$`);
  const frozen = createTestPool(workspace.url, {
    options: "-c search_path=public,pg_catalog",
  });
  const app = appFor({ pool: frozen });
  const restore = () =>
    send(app, "POST", `/api/v1/deleted-teams/${id}/restore`, {
      as: admin,
      headers: { "Idempotency-Key": randomUUID() },
      body: { generation: 1 },
    });
  const list = async () =>
    listed(await send(app, "GET", "/api/v1/deleted-teams", { as: admin }));
  const before = () =>
    frozen.query(
      "update project set deletion_deadline=clock_timestamp()+interval '1 millisecond' where id=$1",
      [id],
    );
  await before();
  await purgeDueTeams(database(frozen));
  expect(await list()).toHaveLength(1);
  const gate = await heldTransaction(workspace);
  await gate.query(
    "update project set deletion_deadline=public.clock_timestamp() where id=$1",
    [id],
  );
  const pending = restore();
  settledBeforeTeardown(pending);
  await untilWaitingOnALock(workspace, {
    waiters: [pending],
    blockedBy: gate.pid,
  });
  await gate.end("COMMIT");
  refused(await pending, "not-found");
  expect(await list()).toHaveLength(0);
  await before();
  expect(receipt(await restore()).generation).toBe(2);
});

test("cleanup skips a restoring team and claims an expired team only once", async () => {
  const { workspace, pool, id, preview, remove, restore, purge, due } =
    await setup();
  await pool.query(`create function public.clock_timestamp() returns timestamptz language sql as
    $$ select pg_catalog.clock_timestamp() + interval '720 hours' $$`);
  const later = database(
    createTestPool(workspace.url, {
      options: "-c search_path=public,pg_catalog",
    }),
  );
  for (const first of [true, false]) {
    const { generation } = receipt(await remove((await preview()).token));
    if (!first) await due();
    const barrier = holdQuery(
      workspace,
      (sql) =>
        sql.includes(
          first ? 'from "event_log_head" for update' : 'delete from "favorite"',
        ),
      pg.Client.prototype,
    );
    const winner = first ? restore(generation) : purge();
    settledBeforeTeardown(winner);
    await Promise.race([
      barrier.queried,
      winner.then(() => {
        throw Error("No team lock");
      }),
    ]);
    await purgeDueTeams(later);
    if (first) {
      barrier.resume();
      expect(receipt((await winner) as Sent).generation).toBe(2);
    } else {
      const loser = restore(generation);
      settledBeforeTeardown(loser);
      await untilWaitingOnALock(workspace, { waiters: [loser] });
      barrier.resume();
      await winner;
      refused(await loser, "not-found");
    }
  }
  expect(
    (
      await pool.query(
        "select name,removal_finished_at is not null as done from project where id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ name: "", done: true }]);
  expect(
    (
      await pool.query(
        "select from event where type='project.purged' and project_id=$1",
        [id],
      )
    ).rowCount,
  ).toBe(1);
});

test.each(["the oldest team", "the due list"])(
  "the dispatcher sends a waiting webhook when cleanup fails for %s",
  async (failure) => {
    const { workspace, admin, id, pool, purge } = await setup();
    const next = await createProject(workspace, admin, "NEXT");
    const live = await createProject(workspace, admin, "LIVE");
    const receiver = await startReceiver();
    await act(workspace, admin, "POST", "/api/v1/webhooks", {
      resource: "team",
      teamId: live.id,
      url: receiver.url,
      filter: { types: ["task.created"] },
    });
    const task = await newTask(workspace, admin, {
      teamId: live.id,
      title: "Waiting",
    });
    const deps = dispatcherFor(workspace);
    expect((await fanOut(deps.db)).queued).toBe(1);
    await pool.query(
      `update project set deleted_at=now()-interval '31 days', deletion_generation=1,
    deletion_deadline=now()-case when id=$1 then interval '2 hours' else interval '1 hour' end
    where id in ($1,$2)`,
      [id, next.id],
    );
    const oldest = failure === "the oldest team";
    if (oldest)
      await pool.query(`
    create function interrupt_removal() returns trigger language plpgsql as $$
      begin raise exception 'Removal interrupted'; end $$;
    create trigger interrupt_removal before update of removal_finished_at on project
      for each row when (new.key='ENG') execute function interrupt_removal()`);
    else
      vi.spyOn(deps.db, "select").mockImplementationOnce(() => {
        throw Error("Due list unavailable");
      });
    using log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    using poll = holdDispatcherPoll();
    const stop = await startDispatcher(pool, deps);
    try {
      await poll.waiting;
    } finally {
      await stop();
    }
    expect(
      receiver.received.map((item) => JSON.parse(item.body).taskId),
    ).toEqual([task.id]);
    const purged = async () =>
      (
        await pool.query(
          "select project_id from event where type='project.purged' order by seq",
        )
      ).rows;
    expect(await purged()).toEqual(oldest ? [{ project_id: next.id }] : []);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(oldest ? id : "Due list unavailable"),
    );
    if (oldest) {
      await pool.query("drop trigger interrupt_removal on project");
      await purge();
      expect(await purged()).toEqual([
        { project_id: next.id },
        { project_id: id },
      ]);
    }
  },
);

test("a shared lead role stops removal and leaves all team data hidden", async () => {
  const {
    workspace,
    admin,
    pool,
    id,
    preview,
    remove,
    restore,
    purge,
    due,
    list,
  } = await setup();
  const other = await createProject(workspace, admin, "OPS");
  receipt(await remove((await preview()).token));
  await due();
  await pool.query(
    "insert into label_group(project_id,name) values ($1,'Unexpected')",
    [id],
  );
  await pool.query(
    `with participation as (
       insert into outcome_team(outcome_id,team_id) values (uuidv7(),$1) returning *
     ), shared as (
       insert into outcome_team(outcome_id,team_id) select outcome_id,$2 from participation
     )
     insert into outcome(id,name,lead_team_id) select outcome_id,'Launch',team_id from participation`,
    [id, other.id],
  );
  const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await purge();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("lead"));
  } finally {
    log.mockRestore();
  }
  expect(listed(await list())).toEqual([]);
  refused(await restore(), "not-found");
  expect(
    (
      await pool.query(
        "select from project join project_member m on m.project_id=project.id join status s on s.project_id=project.id join label_group g on g.project_id=project.id where project.id=$1 and removal_finished_at is null",
        [id],
      )
    ).rowCount,
  ).toBe(5);
  expect(
    (await pool.query("select from event where type='project.purged'"))
      .rowCount,
  ).toBe(0);
});

test("interruption after each finish statement leaves the whole team or one finished purge", async () => {
  const {
    workspace,
    app,
    admin,
    pool,
    id,
    key,
    preview,
    remove,
    restore,
    purge,
    due,
  } = await setup();
  const owner = await adminId(workspace);
  result(
    await outcomes(workspace, admin).create({ name: "Garden", leadTeamId: id }),
    201,
  );
  await pool.query(
    "insert into favorite(user_id,team_id,position) values ($1,$2,0)",
    [owner, id],
  );
  await pool.query(
    "insert into view_preferences(type,view_type,project_id,user_id) values ('user','allTasks',$1,$2)",
    [id, owner],
  );
  const snapshot = async () =>
    (
      await pool.query(
        `select name,removal_started_at is not null as started,removal_finished_at is not null as done,
    (select count(*)::int from outcome where lead_team_id=$1) as projects,
    (select count(*)::int from favorite where team_id=$1) as favorites,
    (select count(*)::int from view_preferences where project_id=$1) as preferences,
    (select count(*)::int from project_member where project_id=$1) as members,
    (select count(*)::int from status where project_id=$1) as statuses,
    (select count(*)::int from event where project_id=$1 and type='project.purged' and actor_kind='system') as events,
    (select count(*)::int from auth_audit join actor on actor.id=actor_id where action='teamPurge' and kind='system' and detail->>'teamId'=$1::text) as audits
    from project where id=$1`,
        [id],
      )
    ).rows;
  const before = await snapshot();
  receipt(await remove((await preview()).token));
  receipt(await restore());
  expect(await snapshot()).toEqual(before);
  receipt(await remove((await preview()).token));
  await due();
  await purgeDueTeams(database(pool), async () => false);
  const started = [{ ...before[0], started: true }];
  expect(await snapshot()).toEqual(started);
  using log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const original = pg.Client.prototype.query;
  for (let stop = 1; ; stop++) {
    let index = 0;
    let interrupted = false;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(
      new Proxy(original, {
        apply(target, receiver, args) {
          if (index++ === stop) {
            interrupted = true;
            throw Error("Interrupted cleanup");
          }
          return Reflect.apply(target, receiver, args);
        },
      }),
    );
    try {
      await purge();
    } finally {
      spy.mockRestore();
    }
    if (!interrupted) break;
    expect(log).toHaveBeenCalledWith(expect.stringContaining(id));
    log.mockClear();
    expect(await snapshot()).toEqual(started);
    refused(
      await send(app, "GET", `/api/v1/teams/${key}`, { as: admin }),
      "not-found",
    );
  }
  await purge();
  expect(await snapshot()).toEqual([
    {
      name: "",
      started: true,
      done: true,
      projects: 0,
      favorites: 0,
      preferences: 0,
      members: 0,
      statuses: 0,
      events: 1,
      audits: 1,
    },
  ]);
  refused(
    await send(app, "POST", "/api/v1/teams", {
      as: admin,
      body: { key, name: "Replacement" },
    }),
    "project-key-taken",
  );
}, 30000);

test("the released client keeps listing teams and reading events across deletion and restore", async () => {
  const { workspace, admin, id, preview, remove, restore, app } = await setup();
  const directory = mkdtempSync(join(tmpdir(), "released-client-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const files = execFileSync(
    "git",
    ["archive", "v0.13.0", "packages/sdk/src", "packages/schema/src"],
    { cwd: root, maxBuffer: 4 * 1024 * 1024 },
  );
  execFileSync("tar", ["-xf", "-", "-C", directory], { input: files });
  const packages = join(directory, "packages");
  const modules = join(packages, "node_modules");
  mkdirSync(join(modules, "@resolay"), { recursive: true });
  symlinkSync(
    join(root, "packages/schema/node_modules"),
    join(packages, "schema/node_modules"),
    "junction",
  );
  for (const name of ["standardwebhooks", "zod"])
    symlinkSync(
      join(root, "packages/sdk/node_modules", name),
      join(modules, name),
      "junction",
    );
  writeFileSync(
    join(packages, "schema/package.json"),
    JSON.stringify({ type: "module", exports: "./src/index.ts" }),
  );
  symlinkSync(
    join(packages, "schema"),
    join(modules, "@resolay/schema"),
    "junction",
  );
  const { createClient, readEvents } = (await import(
    join(packages, "sdk/src/index.ts")
  )) as typeof import("@resolay/sdk");
  const { listTeamsRoute } = (await import(
    join(packages, "schema/src/index.ts")
  )) as typeof import("@resolay/schema");
  const key = await personalToken(workspace, admin, ["read"]);
  const client = createClient({
    baseUrl: await listen(app),
    token: key.secret,
  });
  const teams = async () =>
    (await client.requestAll(listTeamsRoute)).map((row) => row.id);
  const after = await lastSeq(workspace);
  expect(await teams()).toContain(id);
  receipt(await remove((await preview()).token));
  expect(await teams()).not.toContain(id);
  const deleted = await readEvents(client, { after });
  expect(deleted.data).toMatchObject([
    { known: false, event: { type: "project.deleted" } },
  ]);
  receipt(await restore());
  expect(await teams()).toContain(id);
  expect(
    (await readEvents(client, { after: deleted.lastSeq })).data,
  ).toMatchObject([{ known: false, event: { type: "project.restored" } }]);
}, 30000);

async function snapshot(
  pool: Workspace["pool"],
  team: string,
  phase: "all" | "survivors" | "purged",
) {
  const { rows } = await pool.query<{ tablename: string }>(
    "select tablename from pg_tables where schemaname='public'",
  );
  const ignored: Record<string, string[]> = {
    project: ["deletion_generation", "skip_delivery_through_seq"],
    webhook_subscription: ["disabled_reason"],
    chat_integration: ["disabled_reason"],
    event_log_head: ["last_seq"],
    api_token: ["last_used_at"],
    rate_limit_bucket: ["level", "updated_at"],
  };
  const keep: Record<string, string> = {};
  if (phase !== "all") keep.project = "id <> $2";
  if (phase === "survivors") {
    for (const name of [
      "project_member",
      "status",
      "label",
      "saved_view",
      "chat_integration",
      "task",
    ])
      keep[name] = "project_id <> $2";
    for (const name of ["webhook_subscription", "outcome_team"])
      keep[name] = "team_id <> $2";
    for (const name of [
      "task_alias",
      "task_change",
      "task_subscriber",
      "comment",
      "task_label",
      "notification",
    ])
      keep[name] = "task_id not in (select id from task where project_id=$2)";
  }
  const tables: Record<string, string[]> = {};
  for (const { tablename: name } of rows) {
    const filter = keep[name];
    const args = [ignored[name] ?? []];
    tables[name] = (
      await pool.query(
        `select encode(sha256(convert_to((to_jsonb(t)-$1::text[])::text,'UTF8')),'hex') as bytes from "${name}" t where ${filter ?? "true"} order by bytes`,
        filter ? [...args, team] : args,
      )
    ).rows.map((row) => row.bytes);
  }
  return tables;
}

function expectPreserved(
  before: Record<string, string[]>,
  after: Record<string, string[]>,
) {
  for (const [table, rows] of Object.entries(before)) {
    const appended = ["event", "auth_audit", "idempotency_key"].includes(table);
    expect(after[table], table).toEqual(
      appended ? expect.arrayContaining(rows) : rows,
    );
  }
}

test.each(["public", "private"] as const)(
  "a %s team's work survives restore and only its own rows are removed",
  async (visibility) => {
    const {
      workspace,
      app,
      admin,
      id,
      key,
      pool,
      preview,
      remove,
      restore,
      due,
      purge,
    } = await setup();
    if (visibility === "public")
      await changeVisibility(workspace, admin, key, visibility);
    const other = await createProject(workspace, admin, "OPS");
    const agent = await addAgent(workspace, "helper");
    const robot = await agentToken(workspace, agent);
    const member = await person(workspace, "gardener");
    await setMember(workspace, key, agent.id);
    await setMember(workspace, key, member.id);
    const moved = await newTask(workspace, admin, {
      teamId: id,
      title: "Leaving",
    });
    await commentOn(workspace, admin, moved.id, "Keep");
    written(await patchTask(workspace, admin, moved.id, { teamId: other.id }));
    const incoming = await newTask(workspace, admin, {
      teamId: other.id,
      title: "Arriving",
    });
    written(await patchTask(workspace, admin, incoming.id, { teamId: id }));
    const shared = result(
      await outcomes(workspace, admin).create({
        name: "Planting",
        leadTeamId: other.id,
        teamIds: [id],
      }),
      201,
    );
    const label = await send(app, "POST", "/api/v1/labels", {
      as: admin,
      body: { projectId: id, name: "Seeds", color: "#123456" },
    });
    expect(label.status, label.text).toBe(201);
    const held = await newTask(workspace, admin, {
      teamId: id,
      title: "Sow",
      outcomeId: shared.id,
      labelIds: [Label.parse(label.body).id],
      assigneeId: member.id,
      delegateId: agent.id,
    });
    const root = await commentOn(workspace, admin, held.id, "Thread");
    const post = (path: string, body: object) =>
      act(workspace, admin, "POST", `/api/v1/${path}`, body);
    await post(`tasks/${held.id}/comments`, {
      body: "Reply",
      parentId: root.id,
    });
    await fanOut(database(pool));
    const [notice] = await inboxOf(workspace, member.credentials);
    if (!notice) throw Error("Expected an assignment notification");
    await act(
      workspace,
      member.credentials,
      "PATCH",
      `/api/v1/notifications/${notice.id}`,
      { snoozedUntilAt: new Date(Date.now() + 86400000).toISOString() },
    );
    await pool.query(
      `with place as (insert into task_alias (project_id, number, task_id) select $1, 1000 + n, uuidv7() from generate_series(1, 298) n returning *)
       insert into task (id, project_id, number, creator_id, status_id, title)
       select task_id, place.project_id, place.number, creator_id, status_id, 'Bed' from place, task where id = $2`,
      [id, held.id],
    );
    await post("views", { name: "Garden", teamId: id, shared: true });
    const { url } = await startReceiver();
    await post("webhooks", { resource: "team", teamId: id, url });
    await post(`teams/${key}/chat-integrations`, {
      target: ChatTarget.options[0],
      url,
    });
    const current = await preview();
    expect(current.counts).toMatchObject({
      openTasks: 300,
      webhooks: 1,
      channels: 1,
      sharedViews: 1,
      agents: 1,
      people: 2,
      sharedProjects: 1,
    });
    expect((await readTask(workspace, robot, held.id)).holderId).toBe(agent.id);
    const head = await lastSeq(workspace);
    const before = await snapshot(pool, id, "all");
    const survivors = await snapshot(pool, id, "survivors");
    receipt(await remove(current.token));
    refused(
      await send(app, "GET", `/api/v1/tasks/${held.id}`, { as: robot }),
      "not-found",
    );
    expect((await listTasks(workspace, robot)).data).toEqual([]);
    expect(await inboxOf(workspace, member.credentials)).toEqual([]);
    receipt(await restore());
    expectPreserved(before, await snapshot(pool, id, "all"));
    expect(
      (
        await pool.query(
          "select data from event where seq>$1 and type='agent.project_access_changed' and subject_id=$2 order by seq",
          [head, agent.id],
        )
      ).rows,
    ).toEqual([
      { data: { addedProjectIds: [], removedProjectIds: [id] } },
      { data: { addedProjectIds: [id], removedProjectIds: [] } },
    ]);
    expect(await readTask(workspace, robot, held.id)).toEqual(held);
    expect(await inboxOf(workspace, member.credentials)).toContainEqual(
      expect.objectContaining({
        id: notice.id,
        snoozedUntilAt: expect.any(String),
      }),
    );
    expect(
      (
        await pool.query(
          "select disabled_reason from webhook_subscription union all select disabled_reason from chat_integration",
        )
      ).rows,
    ).toEqual(Array(2).fill({ disabled_reason: "paused" }));
    receipt(await remove((await preview()).token));
    await due();
    await Promise.all([purge(), purge()]);
    expectPreserved(survivors, await snapshot(pool, id, "purged"));
    expect((await pool.query("select id from task")).rows).toEqual([
      { id: moved.id },
    ]);
    expect(
      (await pool.query("select from event where type='project.purged'"))
        .rowCount,
    ).toBe(1);
  },
  120000,
);

test("suspension returns hidden work without notifying the team", async () => {
  const { workspace, admin, id, key, preview, remove, restore, pool } =
    await setup();
  const agent = await addAgent(workspace, "worker");
  await setMember(workspace, key, agent.id);
  const owner = await adminId(workspace);
  const held = await newTask(workspace, admin, {
    teamId: id,
    title: "Work",
    assigneeId: owner,
    delegateId: agent.id,
  });
  receipt(await remove((await preview()).token));
  const head = await lastSeq(workspace);
  await act(workspace, admin, "PATCH", `/api/v1/agents/${agent.id}`, {
    deactivated: true,
  });
  expect(
    (await pool.query("select delegate_id from task where id=$1", [held.id]))
      .rows,
  ).toEqual([{ delegate_id: null }]);
  await fanOut(database(pool));
  expect(
    (await pool.query("select from notification where event_seq>$1", [head]))
      .rowCount,
  ).toBe(0);
  receipt(await restore());
  expect((await readTask(workspace, admin, held.id)).holderId).toBe(owner);
});
