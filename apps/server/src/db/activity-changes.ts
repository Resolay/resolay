import type { ActorId, ChangedTasks, TaskId } from "@resolay/schema";
import { taskReportLimit } from "@resolay/schema";
import { inArray, sql } from "drizzle-orm";
import { visibleCondition } from "../events/matching.ts";
import { viewerOfCaller } from "../events/viewer.ts";
import type { Caller } from "../http/caller.ts";
import type { Transaction } from "./client.ts";
import { mentionTypes } from "./notifications.ts";
import { readsTeam } from "./projects.ts";
import { task } from "./schema.ts";
import { isWaitingColumn } from "./tasks.ts";

type Change = Pick<
  ChangedTasks["rows"][number],
  "action" | "snoozed" | "unreadComments"
> & {
  id: TaskId;
  at: string;
  writer: ActorId;
  note: string | null;
  giver: ActorId;
  body: string | null;
  author: ActorId;
  mention: boolean;
};

export async function changesOf(
  tx: Transaction,
  caller: Caller,
  joined: boolean,
  start: Date,
  end: Date,
  after?: number,
) {
  const visible = readsTeam(caller, task.projectId, joined ? "joined" : "read");
  const entries =
    after === undefined
      ? sql`
   select task_id, created_at at_time, id, actor_id writer, null::uuid discussion,
     case when changes #> '{title,from}' = 'null'::jsonb then 'created'
       when changes #> '{archivedAt,to}' = 'null'::jsonb then 'restored'
       when changes ? 'archivedAt' then 'archived' else 'updated' end action
   from task_change where created_at >= ${start} and created_at < ${end}
   union all select task_id, created_at, id, author_id, id, 'commented'
   from comment where created_at >= ${start} and created_at < ${end} and deleted_at is null and type <> 'handoff'`
      : sql`
   select event.task_id, occurred_at at_time, seq id, actor_id writer, c.id discussion,
     case when c.id is null then split_part(event.type,'.',2) else 'commented' end action
   from event left join comment c on event.type='comment.created' and c.id=event.subject_id
     and c.task_id=event.task_id and c.deleted_at is null and c.type <> 'handoff'
   where seq > ${after} and (event.type in ('task.created','task.updated','task.archived','task.restored') or c.id is not null)
     and ${visibleCondition(await viewerOfCaller(tx, caller)) ?? sql`true`}`;
  const order = after === undefined ? sql`at_time desc,id desc` : sql`id desc`;
  const { rows } = await tx.execute<Change>(sql`
   with entries as (${entries}), visible as (
     select e.* from entries e join task on task.id=e.task_id where ${visible}
   ), active as (
     select t.task_id,a.* from (select distinct task_id from visible limit ${taskReportLimit + 1}) t
     cross join lateral (
       select c.id comment_id, bool_and(n.snoozed_until_at > ${end} is true) asleep,
         bool_or(${inArray(sql.raw("n.type"), mentionTypes)}) mention
       from notification n left join comment c on c.id=n.comment_id and c.task_id=n.task_id
         and c.deleted_at is null and c.type <> 'handoff' and n.read_at is null and (n.snoozed_until_at > ${end}) is not true
       where n.user_id=${caller.actor.id} and n.task_id=t.task_id and n.archived_at is null group by c.id
     ) a
   ), items as (
     select e.*,coalesce(n.mention,false) mention from visible e
     left join active n on n.task_id=e.task_id and n.comment_id=e.discussion
   ), grouped as (
     select task_id, (array_agg(at_time order by ${order}))[1] at,
       (array_agg(writer order by ${order}))[1] writer, (array_agg(action order by ${order}))[1] action,
       bool_or(mention) mention,
       (array_agg(discussion order by mention desc,${order}) filter(where discussion is not null))[1] latest
     from items group by task_id limit ${taskReportLimit + 1}
   )
   select g.*,task.id,coalesce(s.snoozed,false) snoozed,coalesce(s.unread,0) as "unreadComments",
     h.note,h.giver,left(c.body,2001) body,c.author_id author
   from grouped g join task on task.id=g.task_id join status on status.id=task.status_id left join comment c on c.id=g.latest
   left join (select task_id,bool_and(asleep) snoozed,count(comment_id)::int unread from active group by 1) s on s.task_id=g.task_id
   left join lateral (
     select min(left(n.body,2001)) note,min(r.actor_id::text) giver from task_change r
     left join comment n on n.change_id=r.id and n.deleted_at is null
     where r.task_id=task.id and r.relay and r.created_at=task.holder_since
       and coalesce(r.changes #>> '{delegateId,to}',r.changes #>> '{assigneeId,to}',task.assignee_id::text)=task.holder_id::text
       and coalesce(r.changes #>> '{delegateId,from}',r.changes #>> '{assigneeId,from}') is distinct from task.holder_id::text
     having count(*)=1
   ) h on ${isWaitingColumn}`);
  return new Map(rows.map((r) => [r.id, r]));
}
