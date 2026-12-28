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
import { startReceiver } from "./receiver.ts";
import {
  act,
  lastSeq,
  newTask,
  patchTask,
  person,
  postTask,
  refused,
  written,
} from "./task-fixtures.ts";

async function setup() {
  const workspace = await setUpWorkspace();
  const { admin, app, pool } = workspace;
  const team = await createProject(workspace, admin, "ENG");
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
  refused(await remove(token, admin), "team-changed");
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
  await setMember(workspace, key, owner.id, "member");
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
      [owner, 409],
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
    receipt(await restore(1, owner.credentials));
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
  expect(
    refused(await remove((await preview()).token), "team-not-empty").blockers,
  ).toEqual(["settings"]);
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

test("shared views, settings, statuses, labels, groups, rules and moved tasks block deletion by kind", async () => {
  const { id, key, workspace, app, admin, pool, preview, remove } =
    await setup();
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
  expect(current.reasons).toEqual([
    "taskAliases",
    "projects",
    "views",
    "templates",
    "channels",
    "labels",
    "groups",
    "pullRequestRules",
    "settings",
    "statuses",
  ]);
  const answer = await remove(current.token);
  expect(refused(answer, "team-not-empty")).toMatchObject({
    blockers: current.reasons,
    preview: { reasons: current.reasons },
  });
  expect(answer.text).not.toContain("Shared view");
  expect((await preview()).team.key).toBe(key);
});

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

test.each(["task", "join", "project", "webhook", "view", "move", "delete"])(
  "deletion serializes both ways with a concurrent %s",
  async (kind) => {
    stubAccessDns();
    for (const first of [true, false]) {
      const { workspace, app, id, admin, key, preview, remove, pool } =
        await setup();
      const source = await createProject(workspace, admin, "SRC");
      const task = await newTask(workspace, admin, {
        teamId: source.id,
        title: "Moved",
      });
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
            return send(app, "POST", "/api/v1/outcomes", {
              as: admin,
              body: { name: "Launch", leadTeamId: id },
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
      } else {
        expect(loser.status, loser.text).toBe(409);
        const reasons =
          kind === "task" || kind === "move"
            ? ["tasks", "taskAliases"]
            : [kind === "join" ? "members" : `${kind}s`];
        expect(loser.body).toMatchObject({
          blockers: reasons,
          preview: { team: { id }, reasons },
        });
        const fresh = await preview();
        expect(fresh.team.id).toBe(id);
        expect(fresh.reasons).toEqual(reasons);
        expect(
          refused(await remove(fresh.token), "team-not-empty").blockers,
        ).toEqual(fresh.reasons);
      }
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

test("a lead role stops removal and leaves all team data hidden", async () => {
  const { pool, id, preview, remove, restore, purge, due, list } =
    await setup();
  receipt(await remove((await preview()).token));
  await due();
  await pool.query(
    "insert into label_group(project_id,name) values ($1,'Unexpected')",
    [id],
  );
  await pool.query(
    `with participation as (
       insert into outcome_team(outcome_id,team_id) values (uuidv7(),$1) returning *
     )
     insert into outcome(id,name,lead_team_id) select outcome_id,'Launch',team_id from participation`,
    [id],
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
