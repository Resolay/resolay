import { randomUUID } from "node:crypto";
import { ChatTarget } from "@resolay/schema";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { type Database, database } from "../src/db/client.ts";
import { purgeDueTeams } from "../src/db/team-purge.ts";
import {
  dispatchOnce,
  pruneExpired,
  startDispatcher,
} from "../src/events/dispatcher.ts";
import { dispatcherFor, send } from "./client.ts";
import { holdDispatcherPoll } from "./dispatcher-poll.ts";
import {
  adminId,
  createProject,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  holdQuery,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { startReceiver } from "./receiver.ts";
import {
  act,
  commentOn,
  newTask,
  patchTask,
  refused,
  written,
} from "./task-fixtures.ts";

const references = {
  "chat_delivery.integration_id -> chat_integration.id cascade": "remove",
  "chat_integration.created_by_id -> actor.id": "keep target",
  "chat_integration.project_id -> project.id cascade": "remove",
  "chat_integration.user_id -> app_user.actor_id": "keep target",
  "chat_ping.integration_id -> chat_integration.id cascade": "remove",
  "comment.author_id,author_kind -> actor.id,kind": "keep target",
  "comment.change_id,task_id -> task_change.id,task_id":
    "remove thread together",
  "comment.parent_id,task_id -> comment.id,task_id": "remove thread together",
  "comment.resolved_by_id -> actor.id": "keep target",
  "comment.task_id -> task.id": "remove thread together",
  "dependency.blocked_id -> task.id": "remove internal edges",
  "dependency.blocker_id -> task.id": "remove internal edges",
  "dependency.created_by_id -> actor.id": "keep target",
  "favorite.outcome_id -> outcome.id cascade":
    "remove favorites of removed projects",
  "favorite.task_id -> task.id cascade": "remove favorites",
  "favorite.team_id -> project.id cascade": "remove favorites",
  "favorite.user_id -> app_user.actor_id cascade": "keep target",
  "favorite.view_id -> saved_view.id cascade": "remove favorites",
  "initiative.home_outcome_id -> outcome.id cascade": "remove initiative",
  "initiative.id,home_outcome_id,home_linked -> initiative_outcome.initiative_id,outcome_id,linked":
    "remove with home",
  "initiative.owner_id,owner_kind -> actor.id,kind": "keep target",
  "initiative_outcome.initiative_id -> initiative.id cascade": "remove link",
  "initiative_outcome.outcome_id -> outcome.id cascade": "remove link",
  "label.group_id -> label_group.id": "remove",
  "label.project_id -> project.id": "remove",
  "label_group.project_id -> project.id": "remove",
  "milestone.outcome_id -> outcome.id cascade": "remove milestone",
  "notification.actor_id -> actor.id": "keep target",
  "notification.comment_id -> comment.id": "remove",
  "notification.task_id -> task.id cascade": "remove",
  "notification.user_id -> app_user.actor_id": "keep target",
  "outcome.id,lead_team_id -> outcome_team.outcome_id,team_id":
    "stop for shared lead, remove sole project",
  "outcome.lead_id -> actor.id": "keep target",
  "outcome_decision.actor_id -> actor.id": "keep target",
  "outcome_decision.outcome_id -> outcome.id cascade":
    "remove decisions of removed projects",
  "outcome_decision.outcome_id,item_id,predecessor -> outcome_decision.outcome_id,item_id,version":
    "remove item together",
  "outcome_notice.outcome_update_id -> outcome_update.id cascade":
    "remove notices of removed updates",
  "outcome_notice.user_id -> app_user.actor_id": "keep target",
  "outcome_team.outcome_id -> outcome.id": "remove participation",
  "outcome_team.team_id -> project.id": "remove participation",
  "outcome_update.outcome_id -> outcome.id cascade":
    "remove updates of removed projects",
  "outcome_update.author_id -> actor.id": "keep target",
  "project.key,id -> project_key.key,project_id": "keep target",
  "project_member.actor_id -> actor.id": "keep target",
  "project_member.project_id -> project.id": "remove",
  "push_delivery.notification_id -> notification.id cascade": "remove",
  "push_delivery.subscription_id -> push_subscription.id cascade":
    "keep target",
  "reaction.actor_id -> actor.id": "keep target",
  "reaction.comment_id -> comment.id cascade":
    "remove reactions of removed comments",
  "reaction.outcome_update_id -> outcome_update.id cascade":
    "remove reactions of removed project updates",
  "removed_pull_request.pull_request_id -> pull_request.id": "keep target",
  "removed_pull_request.task_id -> task.id": "remove",
  "required_task.initiative_id -> initiative.id cascade": "remove membership",
  "required_task.outcome_id,milestone_id -> milestone.outcome_id,id cascade":
    "remove membership",
  "required_task.task_id -> task.id cascade": "remove membership",
  "saved_view.owner_id -> actor.id": "keep target",
  "saved_view.project_id -> project.id": "remove",
  "saved_view.updated_by -> actor.id": "keep target",
  "scope_decision.actor_id -> actor.id": "keep target",
  "scope_decision.required_task_id -> required_task.id cascade":
    "remove decision",
  "status.project_id -> project.id": "remove",
  "task.assignee_id -> actor.id": "keep target",
  "task.creator_id -> actor.id": "keep target",
  "task.delegate_id -> actor.id": "keep target",
  "task.id,project_id,number -> task_alias.task_id,project_id,number":
    "remove current tasks",
  "task.outcome_id,project_id -> outcome_team.outcome_id,team_id":
    "remove current tasks",
  "task.parent_id -> task.id": "detach internal parents",
  "task.project_id -> project.id": "remove current tasks",
  "task.status_id,project_id -> status.id,project_id": "remove current tasks",
  "task_alias.project_id -> project.id": "remove aliases of current tasks",
  "task_change.actor_id -> actor.id": "keep target",
  "task_change.task_id -> task.id": "remove",
  "task_duplicate.source_id -> task.id cascade": "remove link",
  "task_duplicate.target_id -> task.id cascade": "remove link",
  "task_label.group_id -> label_group.id": "remove links",
  "task_label.label_id -> label.id": "remove links",
  "task_label.task_id -> task.id": "remove links",
  "task_pull_request.created_by -> actor.id": "keep target",
  "task_pull_request.pull_request_id -> pull_request.id": "keep target",
  "task_pull_request.task_id -> task.id": "remove",
  "task_relation.created_by_id -> actor.id": "keep target",
  "task_relation.task_a -> task.id cascade": "remove link",
  "task_relation.task_b -> task.id cascade": "remove link",
  "task_subscriber.task_id -> task.id cascade": "remove",
  "task_subscriber.user_id -> app_user.actor_id": "keep target",
  "task_template.team_id -> project.id": "remove",
  "team_pull_request_status.project_id -> project.id": "remove",
  "team_pull_request_status.status_id,project_id -> status.id,project_id cascade":
    "remove",
  "view_display.user_id -> app_user.actor_id cascade": "keep target",
  "view_display.view_id -> saved_view.id cascade": "remove",
  "view_preferences.project_id -> project.id": "remove",
  "view_preferences.user_id -> app_user.actor_id": "keep target",
  "webhook_delivery.subscription_id -> webhook_subscription.id cascade":
    "remove",
  "webhook_subscription.owner_id -> actor.id": "keep target",
  "webhook_subscription.owner_id,owner_kind -> actor.id,kind": "keep target",
  "webhook_subscription.team_id -> project.id": "remove",
};

test("every foreign key reachable from a team has a removal decision", async () => {
  const { pool } = await setUpWorkspace();
  const { rows } = await pool.query(`
 with recursive affected(oid) as (
   select 'project_key'::regclass::oid
   union
   select conrelid from pg_constraint join affected on confrelid = affected.oid where contype='f'
 )
 select format('%s.%s -> %s.%s%s',conrelid::regclass,
   (select string_agg(attname,',' order by i) from unnest(conkey) with ordinality a(n,i)
     join pg_attribute on attrelid=conrelid and attnum=n),
   confrelid::regclass,
   (select string_agg(attname,',' order by i) from unnest(confkey) with ordinality a(n,i)
     join pg_attribute on attrelid=confrelid and attnum=n),
   case confdeltype when 'c' then ' cascade' when 'a' then '' else ' other' end) as link
 from pg_constraint where contype='f' and conrelid in (select oid from affected)`);
  expect(rows.map(({ link }) => link).sort()).toEqual(
    Object.keys(references).sort(),
  );
});

test("purging a team removes related task links across teams and keeps the staying task", async () => {
  const { workspace, admin, pool, db, team, live, expire, count } =
    await setup();
  const goingA = await newTask(workspace, admin, {
    teamId: team.id,
    title: "Going A",
  });
  const goingB = await newTask(workspace, admin, {
    teamId: team.id,
    title: "Going B",
  });
  const staying = await newTask(workspace, admin, {
    teamId: live.id,
    title: "Staying",
  });
  written(
    await patchTask(workspace, admin, goingA.id, {
      related: [goingB.id, staying.id],
    }),
  );
  await expire();
  await purgeDueTeams(db);
  expect(await count()).toBe(0);
  expect((await pool.query("select 1 from task_relation")).rows).toEqual([]);
  const kept = await send(workspace.app, "GET", `/api/v1/tasks/${staying.id}`, {
    as: admin,
  });
  expect(kept.status, kept.text).toBe(200);
  expect(kept.body).toMatchObject({ id: staying.id, related: [] });
});

async function setup() {
  const workspace = await setUpWorkspace();
  const { admin, pool, app } = workspace;
  const team = await createProject(workspace, admin, "OLD");
  const live = await createProject(workspace, admin, "LIVE");
  const owner = await adminId(workspace);
  const expire = async (id = team.id) =>
    pool.query(
      `update project set deleted_at=now()-interval '31 days',
 deletion_deadline=now()-interval '1 day', deletion_generation=1 where id=$1`,
      [id],
    );
  const db = database(pool);
  const count = async () =>
    Number(
      (
        await pool.query("select count(*) from task where project_id=$1", [
          team.id,
        ])
      ).rows[0].count,
    );
  return { workspace, admin, pool, app, db, team, live, owner, expire, count };
}

async function seed({ pool }: Workspace, id: string, owner: string, n: number) {
  await pool.query(
    `with places as (
   insert into task_alias(project_id,number,task_id)
   select $1,i,uuidv7() from generate_series(1,$3::int) i returning *
 )
 insert into task(id,project_id,number,status_id,creator_id,title)
 select task_id,project_id,number,(select id from status where project_id=$1 limit 1),$2,'Task' from places`,
    [id, owner, n],
  );
}

test("each committed part survives a stop and only one worker finishes", async () => {
  const { workspace, pool, team, owner, expire, db, count, app, admin } =
    await setup();
  expect(
    (
      await send(app, "PATCH", "/api/v1/teams/OLD", {
        as: admin,
        body: { description: "Work that will be removed" },
      })
    ).status,
  ).toBe(200);
  await seed(workspace, team.id, owner, 251);
  await pool.query(
    `update task set parent_id=(select id from task where number=1) where number=251`,
  );
  await pool.query(
    `insert into dependency(blocker_id,blocked_id,created_by_id)
 select a.id,b.id,$1 from task a,task b where a.number=251 and b.number=1`,
    [owner],
  );
  await expire();
  const stop = async () => false;
  for (const remaining of [251, 1, 0]) {
    await purgeDueTeams(db, stop);
    expect(await count()).toBe(remaining);
    expect(
      (await pool.query("select number from task order by id limit 1")).rows,
    ).toEqual(remaining ? [{ number: 252 - remaining }] : []);
    expect(
      (
        await pool.query(
          "select from project where id=$1 and removal_started_at is not null and removal_finished_at is null",
          [team.id],
        )
      ).rowCount,
    ).toBe(1);
    refused(
      await send(app, "GET", "/api/v1/teams/OLD", { as: admin }),
      "not-found",
    );
    refused(
      await send(app, "GET", "/api/v1/tasks/OLD-251", { as: admin }),
      "not-found",
    );
    refused(
      await send(app, "POST", `/api/v1/deleted-teams/${team.id}/restore`, {
        as: admin,
        headers: { "Idempotency-Key": randomUUID() },
        body: { generation: 1 },
      }),
      "not-found",
    );
    expect(
      (await pool.query("select from event where type='project.purged'"))
        .rowCount,
    ).toBe(0);
  }
  const gate = holdQuery(
    workspace,
    (q) => q.includes('delete from "favorite"'),
    pg.Client.prototype,
  );
  const first = purgeDueTeams(db, stop);
  settledBeforeTeardown(first);
  await gate.queried;
  await purgeDueTeams(db);
  gate.resume();
  await first;
  await purgeDueTeams(db);
  expect(
    (await pool.query("select from event where type='project.purged'"))
      .rowCount,
  ).toBe(1);
  expect(
    (await pool.query("select from auth_audit where action='teamPurge'"))
      .rowCount,
  ).toBe(1);
  expect(
    (
      await pool.query("select description from project where id = $1", [
        team.id,
      ])
    ).rows,
  ).toEqual([{ description: null }]);
});

test("a changed generation stops the next part and started teams resume first", async () => {
  const { workspace, pool, team, live, owner, expire, db, count } =
    await setup();
  await seed(workspace, team.id, owner, 1);
  await expire();
  let changed = false;
  await purgeDueTeams(db, async () => {
    if (changed) return false;
    changed = true;
    await pool.query("update project set deletion_generation=3 where id=$1", [
      team.id,
    ]);
    return true;
  });
  expect(await count()).toBe(1);
  await expire(live.id);
  await pool.query(
    "update project set deletion_deadline=deleted_at+interval '1 day' where id=$1",
    [live.id],
  );
  await purgeDueTeams(db, async () => false);
  expect(await count()).toBe(0);
});

test.each([
  ["parent", false],
  ["dependency", false],
  ["lead", false],
  ["parent", true],
  ["dependency", true],
] as const)(
  "a %s link stops only its team before any row goes (already started %s)",
  async (kind, started) => {
    const { workspace, pool, team, live, admin, owner, expire, db, count } =
      await setup();
    await seed(workspace, team.id, owner, 251);
    const outside = await newTask(workspace, admin, {
      teamId: live.id,
      title: "Outside",
    });
    const next = await createProject(workspace, admin, "NEXT");
    if (kind === "lead")
      result(
        await outcomes(workspace, admin).create({
          name: "Shared",
          leadTeamId: team.id,
          teamIds: [live.id],
        }),
        201,
      );
    await expire();
    if (started) await purgeDueTeams(db, async () => false);
    const number = started ? 2 : 251;
    if (kind === "parent")
      await pool.query(
        "update task set parent_id=(select id from task where number=$2) where id=$1",
        [outside.id, number],
      );
    if (kind === "dependency")
      await pool.query(
        "insert into dependency(blocker_id,blocked_id,created_by_id) select id,$1,$2 from task where number=$3",
        [outside.id, owner, number],
      );
    await expire(next.id);
    using log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await purgeDueTeams(db);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`${team.id}.*${kind}`)),
    );
    expect(
      (
        await pool.query(
          "select removal_started_at is not null as started from project where id=$1",
          [team.id],
        )
      ).rows,
    ).toEqual([{ started }]);
    expect(await count()).toBe(251);
    expect((await pool.query("select from task_alias")).rowCount).toBe(252);
    expect(
      (
        await pool.query(
          "select project_id from event where type='project.purged'",
        )
      ).rows,
    ).toEqual([{ project_id: next.id }]);
    refused(
      await send(workspace.app, "GET", "/api/v1/teams/OLD", { as: admin }),
      "not-found",
    );
  },
);

test("ownership follows both moves and every surviving row stays byte for byte the same", async () => {
  const { workspace, app, admin, pool, team, live, owner, expire, db } =
    await setup();
  const separate = await createProject(workspace, admin, "SOLO");
  await newTask(workspace, admin, { teamId: separate.id, title: "Separate" });
  const left = await newTask(workspace, admin, {
    teamId: team.id,
    title: "Leaves",
  });
  const came = await newTask(workspace, admin, {
    teamId: live.id,
    title: "Arrives",
  });
  for (const item of [left, came])
    await commentOn(workspace, admin, item.id, "Before moving");
  const move = async (id: string, teamId: string, key: string) =>
    written(
      await patchTask(
        workspace,
        admin,
        id,
        { teamId },
        { "Idempotency-Key": key },
      ),
    ).task;
  const moved = await move(left.id, live.id, "keep");
  await move(came.id, team.id, "remove");
  const shared = result(
    await outcomes(workspace, admin).create({
      name: "Shared",
      leadTeamId: live.id,
      teamIds: [team.id],
    }),
    201,
  );
  await pool.query(
    "insert into outcome_update(outcome_id, author_id, health, body) values ($1, $2, 'atRisk', 'Keep')",
    [shared.id, owner],
  );
  await pool.query(
    `insert into outcome_decision(outcome_id,item_id,version,body,actor_id)
     select $1,$2,version,'Keep',$3 from generate_series(1,2) version`,
    [shared.id, randomUUID(), owner],
  );
  await pool.query("update task set outcome_id=$1 where id in ($2,$3)", [
    shared.id,
    left.id,
    came.id,
  ]);
  await pool.query(
    "insert into pull_request(owner,name,number) values ('org','repo',1),('org','repo',2)",
  );
  await pool.query("insert into label(name,color) values ('Shared','#123456')");
  await pool.query(
    "insert into favorite(user_id,outcome_id,position) values ($1,$2,0)",
    [owner, shared.id],
  );
  const attach = async (id: string, seq: number) => {
    await pool.query(
      "insert into task_pull_request(task_id,pull_request_id,created_by,created_at) select $1,id,$2,now() from pull_request where number=1",
      [id, owner],
    );
    await pool.query(
      "insert into removed_pull_request(task_id,pull_request_id) select $1,id from pull_request where number=2",
      [id],
    );
    await pool.query(
      "insert into task_label(task_id,label_id) select $1,id from label",
      [id],
    );
    await pool.query(
      "insert into favorite(user_id,task_id,position) values ($1,$2,1)",
      [owner, id],
    );
    await pool.query(
      `with notice as (insert into notification(user_id,event_seq,type,task_id,comment_id,created_at)
   select $1,$3,'taskNewComment',$2,id,now() from comment where task_id=$2 limit 1 returning id)
   insert into notification_email(user_id,notification_ids,next_attempt_at) select $1,array[id],now()-interval '31 days' from notice`,
      [owner, id, seq],
    );
  };
  await attach(left.id, 1);
  const preserved: Record<string, [string, ...string[]]> = {
    project: ["id <> $1", team.id],
    project_member: ["project_id <> $1", team.id],
    status: ["project_id <> $1", team.id],
    outcome_team: ["team_id <> $1", team.id],
    task: ["id <> $1", came.id],
    task_alias: ["task_id <> $1", came.id],
    comment: ["task_id <> $1", came.id],
    task_change: ["task_id <> $1", came.id],
    task_subscriber: ["task_id <> $1", came.id],
  };
  const copy = async (before: boolean) => {
    const tables = new Set([
      ...Object.keys(references).map((link) =>
        link.slice(0, link.indexOf(".")),
      ),
      "project",
      "project_key",
      "actor",
      "pull_request",
      "notification_email",
      "idempotency_key",
    ]);
    const rows: Record<string, string[]> = {};
    for (const name of tables) {
      const [filter, ...args] = (before || name === "project"
        ? preserved[name]
        : undefined) ?? ["true"];
      rows[name] = (
        await pool.query(
          `select row_to_json(t)::text as bytes from "${name}" t where ${filter} order by bytes`,
          args,
        )
      ).rows.map((row) => row.bytes);
    }
    return rows;
  };
  const before = await copy(true);
  await attach(came.id, 2);
  await dispatchOnce(dispatcherFor(workspace));
  await pruneExpired(db);
  expect(
    (await pool.query("select from notification_email where state='pending'"))
      .rowCount,
  ).toBe(2);
  await pool.query(
    "update notification_email set notification_ids=array(select id from notification order by event_seq) where id=1",
  );
  await pool.query(
    `with g as (insert into label_group(project_id,name) values ($1,'Group') returning id),
 l as (insert into label(group_id,project_id,name,color) select id,$1,'Local','#123456' from g returning *)
 insert into task_label(task_id,label_id,group_id) select $2,id,group_id from l`,
    [team.id, came.id],
  );
  await pool.query(
    "insert into team_pull_request_status(project_id,stage,status_id) select $1,'draft',id from status where project_id=$1 limit 1",
    [team.id],
  );
  await pool.query(
    "insert into task_template(team_id,name,title,description) values ($1,'Template','Title','')",
    [team.id],
  );
  await pool.query(
    `with hook as (insert into webhook_subscription(owner_id,owner_kind,url,event_filter,resource,team_id,signing_secret,fanout_seq)
 values ($1,'human','https://example.test','{}','team',$2,'',0) returning id)
 insert into webhook_delivery(subscription_id,event_seq) select id,1 from hook`,
    [owner, team.id],
  );
  await pool.query(
    `with channel as (insert into chat_integration(target,url,url_hint,project_id,created_by_id,fanout_seq)
 values ($1,'','channel',$2,$3,0) returning id),
 ping as (insert into chat_ping(integration_id) select id from channel)
 insert into chat_delivery(integration_id,event_seq) select id,1 from channel`,
    [ChatTarget.options[0], team.id, owner],
  );
  await pool.query(
    `with v as (insert into saved_view(project_id,owner_id,name,shared,view_type,filter,display,time_zone,updated_by)
 values ($1,$2,'Shared',true,'allTasks','[]','{}','UTC',$2) returning id),
 display as (insert into view_display(view_id,user_id,preferences) select id,$2,'{}' from v)
 insert into favorite(view_id,user_id,position) select id,$2,2 from v`,
    [team.id, owner],
  );
  await expire();
  await purgeDueTeams(db);
  expect(await copy(false)).toEqual(before);
  const read = (ref: string) =>
    send(app, "GET", `/api/v1/tasks/${ref}`, { as: admin });
  expect((await read(left.identifier)).body).toMatchObject({
    id: left.id,
    identifier: moved.identifier,
  });
  refused(await read(came.identifier), "not-found");
});

async function addPlan(
  pool: pg.Pool,
  owner: string,
  outcomeId: string,
  initiativeId: string = randomUUID(),
) {
  await pool.query(
    `with plan as (
       insert into initiative(id,name,goal,owner_id,owner_kind,target_on,home_outcome_id,withdrawn)
       values ($1,'Plan','Ship',$2,'human',current_date,$3,true) returning id
     ) insert into initiative_outcome(initiative_id,outcome_id) select id,$3 from plan`,
    [initiativeId, owner, outcomeId],
  );
  const { rows } = await pool.query<{ id: string }>(
    "insert into milestone(outcome_id,name,target_on) values ($1,'Open',current_date) returning id",
    [outcomeId],
  );
  return [
    { initiative_id: initiativeId },
    { milestone_id: rows[0]?.id, outcome_id: outcomeId },
  ];
}

async function addMembers(pool: pg.Pool, owner: string, members: object[]) {
  await pool.query(
    `with members as (
       insert into required_task(id,initiative_id,milestone_id,outcome_id,task_id,origin,included)
       select id,initiative_id,milestone_id,outcome_id,task_id,'initial',included
       from jsonb_populate_recordset(null::required_task,$1) returning id
     ) insert into scope_decision(required_task_id,version,action,actor_id)
       select id,1,'initial',$2 from members`,
    [JSON.stringify(members), owner],
  );
}

async function planRows(pool: pg.Pool) {
  const rows: Record<string, string[]> = {};
  for (const name of [
    "task",
    "outcome",
    "initiative",
    "initiative_outcome",
    "milestone",
    "required_task",
    "scope_decision",
  ])
    rows[name] = (
      await pool.query<{ bytes: string }>(
        `select row_to_json(t)::text as bytes from ${name} t order by bytes`,
      )
    ).rows.map(({ bytes }) => bytes);
  return rows;
}

async function purgeBehindLowest(
  workspace: Workspace,
  db: Database,
  teamId: string,
  key: "required_task.id" | "initiative_outcome.initiative_id",
  ids: string[],
) {
  const [lowest, ...higher] = ids.toSorted();
  const lock = `select from ${key.split(".")[0]} where ${key} = any($1) for update`;
  const holder = await heldTransaction(workspace);
  await holder.query(lock, [[lowest]]);
  const purge = purgeDueTeams(db);
  settledBeforeTeardown(purge);
  await untilWaitingOnALock(workspace, {
    waiters: [purge],
    blockedBy: holder.pid,
  });
  await holder.query("savepoint higher");
  const higherRows = await holder.query(`${lock} nowait`, [higher]).then(
    () => "free",
    ({ code }) => code,
  );
  await holder.query("rollback to savepoint higher");
  await holder.end("ROLLBACK");
  await purge;
  const finished = await workspace.pool.query(
    "select from project where id=$1 and removal_finished_at is not null",
    [teamId],
  );
  expect(finished.rowCount).toBe(1);
  return higherRows;
}

test.each(["tasks", "projects"] as const)(
  "removing a team's %s waits for the lowest required task before holding others",
  async (removed) => {
    const { workspace, admin, pool, db, live, owner, expire } = await setup();
    const api = outcomes(workspace, admin);
    const makeOutcome = async (leadTeamId: string) =>
      result(await api.create({ name: "Work", leadTeamId }), 201).id;
    const makeTasks = async (teamId: string) => [
      await newTask(workspace, admin, { teamId, title: "First" }),
      await newTask(workspace, admin, { teamId, title: "Second" }),
    ];
    const stayingTasks = await makeTasks(live.id);
    const stayingPlan = await addPlan(pool, owner, await makeOutcome(live.id));
    const membersOf = (
      plan: object[],
      tasks: { id: string }[],
      ids: string[],
    ) =>
      plan.flatMap((parent, i) =>
        tasks.map((task, j) => ({
          ...parent,
          id: ids[i * 2 + j],
          task_id: task.id,
          included: i !== j,
        })),
      );
    const newIds = () => Array.from({ length: 4 }, () => randomUUID()).sort();
    await addMembers(
      pool,
      owner,
      membersOf(stayingPlan, stayingTasks, newIds()),
    );
    const before = await planRows(pool);
    const higherRows: string[] = [];
    for (const key of ["UP", "DOWN"]) {
      const going = await createProject(workspace, admin, key);
      const ids = newIds();
      if (key === "DOWN") ids.reverse();
      const members =
        removed === "tasks"
          ? membersOf(stayingPlan, await makeTasks(going.id), ids)
          : membersOf(
              await addPlan(pool, owner, await makeOutcome(going.id)),
              stayingTasks,
              ids,
            );
      await addMembers(pool, owner, members);
      await expire(going.id);
      higherRows.push(
        await purgeBehindLowest(
          workspace,
          db,
          going.id,
          "required_task.id",
          ids,
        ),
      );
      expect(await planRows(pool)).toEqual(before);
    }
    expect(higherRows).toEqual(["free", "free"]);
  },
);

test.each(["team", "project"] as const)(
  "clearing a saved place by its %s waits for it before holding removed memberships",
  async (end) => {
    const { workspace, admin, pool, db, team, live, owner, expire } =
      await setup();
    const api = outcomes(workspace, admin);
    const makeOutcome = async (leadTeamId: string) =>
      result(await api.create({ name: "Work", leadTeamId }), 201).id;
    const task = await newTask(workspace, admin, {
      teamId: live.id,
      title: "Stay",
    });
    const ids = Array.from({ length: 3 }, () => randomUUID()).sort();
    const [lowest, ...higher] = ids;
    const kept = await makeOutcome(live.id);
    const [parent] = await addPlan(pool, owner, kept);
    await addMembers(pool, owner, [
      { ...parent, id: lowest, task_id: task.id, included: false },
    ]);
    const before = await planRows(pool);
    const doomed = await makeOutcome(team.id);
    const leaving = await addPlan(pool, owner, doomed);
    await addMembers(
      pool,
      owner,
      leaving.map((plan, i) => ({
        ...plan,
        id: higher[i],
        task_id: task.id,
        included: true,
      })),
    );
    await pool.query(
      "update required_task set last_team_id=$1, last_outcome_id=$2 where id=$3",
      end === "team" ? [team.id, kept, lowest] : [live.id, doomed, lowest],
    );
    await expire();
    expect(
      await purgeBehindLowest(workspace, db, team.id, "required_task.id", ids),
    ).toBe("free");
    expect(await planRows(pool)).toEqual(before);
  },
);

test("removing a project waits for the lowest crossed initiative link before holding others", async () => {
  const { workspace, admin, pool, db, live, owner, expire } = await setup();
  const api = outcomes(workspace, admin);
  const makeOutcome = async (leadTeamId: string) =>
    result(await api.create({ name: "Work", leadTeamId }), 201).id;
  const [lower = "", staying = "", upper = ""] = Array.from({ length: 3 }, () =>
    randomUUID(),
  ).sort();
  const kept = await makeOutcome(live.id);
  await addPlan(pool, owner, kept, staying);
  const before = await planRows(pool);
  const higherRows: string[] = [];
  for (const [key, leaving] of [
    ["UP", lower],
    ["DOWN", upper],
  ] as const) {
    const going = await createProject(workspace, admin, key);
    const doomed = await makeOutcome(going.id);
    await addPlan(pool, owner, doomed, leaving);
    await pool.query(
      "insert into initiative_outcome(initiative_id,outcome_id,linked) values ($1,$2,false),($3,$4,false)",
      [leaving, kept, staying, doomed],
    );
    await expire(going.id);
    higherRows.push(
      await purgeBehindLowest(
        workspace,
        db,
        going.id,
        "initiative_outcome.initiative_id",
        [leaving, staying],
      ),
    );
    expect(await planRows(pool)).toEqual(before);
  }
  expect(higherRows).toEqual(["free", "free"]);
});

test("large teams yield to a live webhook between task batches", async () => {
  const { workspace, admin, pool, team, live, owner, expire, count } =
    await setup();
  const size = 20000;
  await seed(workspace, team.id, owner, size);
  await pool.query(
    `insert into task_change(task_id,actor_id,changes) select id,$1,'{"title":"Task"}' from task`,
    [owner],
  );
  await pool.query(`insert into comment(task_id,author_id,author_kind,type,body,change_id)
 select task_id,actor_id,'human','handoff','Root',id from task_change`);
  for (let i = 1; i <= 4; i++)
    await pool.query(
      `insert into comment(task_id,author_id,author_kind,type,parent_id,body)
 select task_id,author_id,author_kind,'comment',id,$1 from comment where body=$2`,
      [String(i), i === 1 ? "Root" : String(i - 1)],
    );
  await pool.query(`with root as (
    select id,task_id,author_id from comment where body='Root' order by task_id limit 1
  ), replies as (select uuidv7() id,n from generate_series(1,3000) n)
  insert into comment(id,task_id,author_id,author_kind,type,parent_id,body)
  select replies.id,task_id,author_id,'human','comment',lag(replies.id,1,root.id) over(order by n),'Deep'
  from replies cross join root`);
  await pool.query(
    `insert into notification(user_id,event_seq,type,task_id,comment_id,created_at)
 select $1,row_number() over (order by task_id),'taskNewComment',task_id,id,now() from comment where body='4'`,
    [owner],
  );
  await pool.query(
    "insert into notification_email(user_id,notification_ids) select user_id,array[id] from notification",
  );
  await pool.query(`with sub as (insert into push_subscription(user_id,session_id_hash,channel,endpoint,endpoint_hash,keys,endpoint_hint)
 select user_id,id_hash,'desktop','','','','test' from web_session limit 1 returning id)
 insert into push_delivery(subscription_id,event_seq,notification_id,state)
 select sub.id,event_seq,n.id,'succeeded' from sub,notification n`);
  await pool.query(`with pr as (insert into pull_request(owner,name,number) values ('org','repo',1) returning id)
 insert into task_pull_request(task_id,pull_request_id,created_by,created_at)
 select task.id,pr.id,creator_id,now() from task,pr`);
  await pool.query(
    `with l as (insert into label(project_id,name,color) values ($1,'Label','#123456') returning id)
 insert into task_label(task_id,label_id) select task.id,l.id from task,l`,
    [team.id],
  );
  await pool.query(`insert into idempotency_key(actor_id,key,fingerprint,response_status,response_body,created_at)
 select creator_id,id::text,'',201,jsonb_build_object('task',jsonb_build_object('id',id)),now()-interval '31 days' from task`);
  const tables = [
    "task_change",
    "notification",
    "notification_email",
    "push_delivery",
    "task_pull_request",
    "task_label",
    "idempotency_key",
    "comment",
  ];
  const counts = async () =>
    Promise.all(
      tables.map(async (table) =>
        Number(
          (await pool.query(`select count(*) from ${table}`)).rows[0].count,
        ),
      ),
    );
  expect(await counts()).toEqual([...Array(7).fill(size), 5 * size + 3000]);
  const other = await createProject(workspace, admin, "OTHER");
  await seed(workspace, other.id, owner, 100_000);
  await pool.query("analyze");
  let ready = 0;
  let arrived = 0;
  const durations: number[] = [];
  let deliveredAfter = 0;
  let queuedBeforeNextPart = false;
  let commentDeletes = 0;
  const receiver = await startReceiver(undefined, () => {
    arrived = performance.now();
    deliveredAfter = durations.length;
    return { status: 204 };
  });
  await act(workspace, admin, "POST", "/api/v1/webhooks", {
    resource: "team",
    teamId: live.id,
    url: receiver.url,
    filter: { types: ["task.created"] },
  });
  await expire();
  const began = new Map<pg.Client, number>();
  const parts = new Set<pg.Client>();
  const original = pg.Client.prototype.query;
  using _queries = vi.spyOn(pg.Client.prototype, "query").mockImplementation(
    new Proxy(original, {
      apply(target, client, args) {
        const q = typeof args[0] === "string" ? args[0] : args[0].text;
        if (q === "begin") began.set(client, performance.now());
        if (q.includes('delete from "comment"')) commentDeletes++;
        if (
          q.includes('from "project"') &&
          q.includes("for update skip locked")
        )
          parts.add(client);
        if (!ready && q.includes('update "task" set parent_id')) {
          return pool
            .query(
              `with head as (update event_log_head set last_seq=last_seq+1000 returning last_seq)
            insert into event(seq,type,actor_id,actor_kind,subject_type,subject_id,project_id,data)
            select last_seq-i,type,actor_id,actor_kind,subject_type,subject_id,project_id,data
            from head,generate_series(0,999) i,event where project_id=$1 and type='project.created'`,
              [other.id],
            )
            .then(async ({ rowCount }) => {
              if (rowCount !== 1000) throw Error("Missing event page");
              await newTask(workspace, admin, {
                teamId: live.id,
                title: "Deliver",
              });
              ready = performance.now();
              return Reflect.apply(target, client, args);
            });
        }
        if (
          durations.length === 2 &&
          q.includes('from "project"') &&
          q.includes("for update skip locked")
        ) {
          return pool
            .query("select from webhook_delivery")
            .then(({ rowCount }) => {
              queuedBeforeNextPart = rowCount === 1;
              return Reflect.apply(target, client, args);
            });
        }
        const answer = Reflect.apply(target, client, args);
        if (q === "commit" && parts.delete(client))
          return answer.then((value: unknown) => {
            durations.push(performance.now() - (began.get(client) ?? 0));
            return value;
          });
        return answer;
      },
    }),
  );
  using poll = holdDispatcherPoll();
  const start = performance.now();
  const stop = await startDispatcher(pool, dispatcherFor(workspace));
  try {
    await poll.waiting;
  } finally {
    await stop();
  }
  const elapsed = performance.now() - start;
  expect(await count()).toBe(0);
  expect(await counts()).toEqual([1, ...Array(7).fill(0)]);
  expect((await pool.query("select count(*) from task_alias")).rows).toEqual([
    { count: "100001" },
  ]);
  expect(
    (
      await pool.query(
        "select count(*)::int as kept from task where project_id=$1",
        [other.id],
      )
    ).rows,
  ).toEqual([{ kept: 100_000 }]);
  expect(commentDeletes).toBe(size / 250);
  expect(durations).toHaveLength(size / 250 + 2);
  expect(receiver.received).toHaveLength(1);
  expect(queuedBeforeNextPart).toBe(true);
  expect(deliveredAfter).toBe(2);
  process.stdout.write(
    `${durations.length} parts in ${elapsed.toFixed(1)} ms, deep thread ${durations[1]?.toFixed(1)} ms, longest part ${Math.max(...durations).toFixed(1)} ms, webhook ${(arrived - ready).toFixed(1)} ms\n`,
  );
}, 120000);
