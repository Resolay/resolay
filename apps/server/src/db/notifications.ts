import {
  type Actor,
  ActorId,
  CommentId,
  commentExcerptLength,
  InboxTab,
  inboxTabOf,
  Notification,
  NotificationId,
  type NotificationSettings,
  NotificationType,
  notificationCategoryOf,
  OutcomeNotice,
  type OutcomeNoticeId,
  TaskId,
  type UpdateNotification,
  type UpdateNotificationSettings,
  withTeamId,
} from "@resolay/schema";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lte,
  ne,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { AnyPgColumn, PgUpdateSetSource } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { Reader } from "../auth/scopes.ts";
import { lineExcerpt } from "../domain/excerpt.ts";
import {
  asksForEmail,
  categoriesGainingEmail,
  defaultNotificationSettings,
  mergedSettings,
} from "../domain/notification-settings.ts";
import { addressOf } from "../domain/pull-requests.ts";
import type { Database, Queryable } from "./client.ts";
import { summaries } from "./graph.ts";
import { lockEmailOfPerson, lockNotificationFanOut } from "./locks.ts";
import { canReadOutcome } from "./outcome-visibility.ts";
import {
  actor,
  comment,
  event,
  notification,
  notificationEmail,
  notificationSettings,
  outcome,
  outcomeNotice,
  outcomeUpdate,
  status,
  task,
  taskChange,
} from "./schema.ts";
import { actorRefs, readableBy, visibleTo } from "./tasks.ts";

const InboxRow = z.object({
  id: NotificationId,
  type: NotificationType,
  inbox_tab: InboxTab,
  task_id: TaskId,
  comment_id: CommentId.nullable(),
  actor_id: ActorId.nullable(),
  pull_request_url: z.string().nullable().optional(),
  created_at: z.coerce.date(),
  archived_at: z.coerce.date().nullable(),
  emailed_at: z.coerce.date().nullable(),
  unread: z.boolean(),
  unread_mention: z.boolean(),
  mention_comment_id: CommentId.nullable(),
  preview_comment_id: CommentId.nullable(),
  holder_mention_id: CommentId.nullable(),
  holder_mention_at: z.coerce.date().nullable(),
  last_read_at: z.coerce.date().nullable(),
  wakes_at: z.coerce.date().nullable(),
});
type InboxRow = z.infer<typeof InboxRow>;

const priorityTypes = NotificationType.options.filter(
  (type) => inboxTabOf[type] === "priority",
);

export const mentionTypes = NotificationType.options.filter(
  (type) => notificationCategoryOf[type] === "mentions",
);

export const awake = (snoozedUntilAt: SQL | AnyPgColumn) =>
  sql`(${snoozedUntilAt} IS NULL OR ${snoozedUntilAt} <= statement_timestamp())`;

export const neverEmailedNorSkipped = and(
  isNull(notification.emailedAt),
  isNull(notification.emailSkippedAt),
);

function inADigestNotYetSent(userId: ActorId | undefined): SQL {
  const ofThePerson = userId
    ? sql`AND ${notificationEmail.userId} = ${userId}`
    : sql``;
  return inArray(
    notification.id,
    sql`(SELECT unnest(${notificationEmail.notificationIds}) FROM ${notificationEmail}
      WHERE ${notificationEmail.state} = 'pending' ${ofThePerson})`,
  );
}

function lockInIdOrder(db: Queryable, where: SQL | undefined) {
  return db
    .select({ id: notification.id })
    .from(notification)
    .where(where)
    .orderBy(asc(notification.id))
    .for("update");
}

export function updateInIdOrder(
  db: Queryable,
  where: SQL | undefined,
  change: PgUpdateSetSource<typeof notification>,
) {
  const locked = db.$with("locked").as(lockInIdOrder(db, where));
  return db
    .with(locked)
    .update(notification)
    .set(change)
    .where(inArray(notification.id, db.select({ id: locked.id }).from(locked)));
}

export async function skipEmailNotYetSent(
  db: Queryable,
  scope:
    | { userId: ActorId; types?: readonly NotificationType[] }
    | { through: number },
): Promise<void> {
  const of = "userId" in scope ? scope : undefined;
  await updateInIdOrder(
    db,
    and(
      isNull(notification.archivedAt),
      isNull(notification.emailSkippedAt),
      or(isNull(notification.emailedAt), inADigestNotYetSent(of?.userId)),
      "through" in scope
        ? lte(notification.eventSeq, scope.through)
        : eq(notification.userId, scope.userId),
      of?.types && inArray(notification.type, [...of.types]),
    ),
    { emailSkippedAt: sql`now()` },
  );
}

export const archivedNow = { archivedAt: sql`now()` };

export async function readUndoneHandoffs(
  db: Queryable,
  reversals: SQL,
  scope: SQL,
): Promise<void> {
  await updateInIdOrder(
    db,
    and(
      isNull(notification.readAt),
      isNull(notification.archivedAt),
      scope,
      sql`${notification.type} IN ('taskReturnedToYou', 'taskDelegatedToYou') AND EXISTS (
        SELECT 1 FROM ${event} sent JOIN (${reversals}) undo(task_id, actor_id, version, assignee_id)
          ON undo.task_id = sent.task_id AND undo.actor_id = sent.actor_id
        CROSS JOIN LATERAL (SELECT CASE WHEN sent.data #> '{change,changes}' ? 'assigneeId'
          THEN sent.data #>> '{change,changes,assigneeId,from}'
          ELSE sent.data #>> '{object,assigneeId}' END AS assignee_id) previous
        WHERE sent.seq = ${notification.eventSeq}
          AND sent.data #>> '{handoff,id}' IS NOT NULL
          AND coalesce(sent.data #>> '{delegate,previous,id}', previous.assignee_id) = sent.actor_id::text
          AND undo.version = (sent.data #>> '{object,version}')::int + 1
          AND undo.assignee_id IS NOT DISTINCT FROM previous.assignee_id)`,
    ),
    { readAt: sql`now()` },
  );
}

export type InboxFilter = {
  unreadOnly: boolean;
  includeSnoozed: boolean;
  holderMentionOnly?: boolean;
  taskId?: TaskId;
  beforeId?: string;
  limit: number;
};

export type InboxGroup = { id: NotificationId; shown: Notification | null };

export async function inboxGroups(
  db: Queryable,
  caller: Reader,
  filter: InboxFilter,
): Promise<InboxGroup[]> {
  const reader = caller.actor;
  const asked = (group: string) => sql`
    SELECT n.comment_id, n.created_at FROM ${notification} n
    JOIN ${task} ON ${task.id} = n.task_id AND ${task.holderId} = n.actor_id
    JOIN ${actor} ON ${actor.id} = n.actor_id AND ${actor.kind} = 'agent'
    JOIN ${comment} ON ${comment.id} = n.comment_id AND ${comment.deletedAt} IS NULL
    WHERE n.user_id = ${reader.id} AND n.task_id = ${sql.raw(group)}.task_id
      AND ${sql.raw(group)}.unread_mention
      AND n.archived_at IS NULL AND n.read_at IS NULL
      AND ${inArray(sql.raw("n.type"), mentionTypes)}
    ORDER BY n.event_seq LIMIT 1`;
  const { rows } = await db.execute(sql`
    WITH active AS (
      SELECT n.* FROM ${notification} n JOIN ${task} ON ${task.id} = n.task_id
      WHERE n.user_id = ${reader.id} AND n.archived_at IS NULL
        ${filter.taskId ? sql`AND n.task_id = ${filter.taskId}` : sql``}
        AND ${readableBy(caller)}
    ), grouped AS (
      SELECT a.task_id, max(a.event_seq) AS newest_seq,
        bool_and(NOT ${awake(sql.raw("a.snoozed_until_at"))}) AS snoozed,
        min(a.snoozed_until_at) AS wakes_at,
        bool_or(a.read_at IS NULL AND ${awake(sql.raw("a.snoozed_until_at"))}) AS unread_awake,
        bool_or(a.read_at IS NULL) AS unread_any,
        bool_or(a.read_at IS NULL AND ${inArray(sql.raw("a.type"), mentionTypes)}) AS unread_mention,
        array_agg(live_comment.id ORDER BY a.event_seq)
          FILTER (WHERE live_comment.id IS NOT NULL) AS mention_comments,
        max(a.read_at) AS last_read_at,
        CASE WHEN bool_or(${inArray(sql.raw("a.type"), priorityTypes)}) THEN 'priority' ELSE 'other' END AS inbox_tab
      FROM active a LEFT JOIN LATERAL (
        SELECT ${comment.id} FROM ${comment}
        WHERE ${comment.id} = a.comment_id AND ${comment.deletedAt} IS NULL
          AND a.read_at IS NULL AND ${inArray(sql.raw("a.type"), mentionTypes)}
        LIMIT 1
      ) live_comment ON true
      GROUP BY a.task_id
    ), shown AS (
      SELECT g.*, CASE WHEN g.snoozed THEN g.unread_any ELSE g.unread_awake END AS unread
      FROM grouped g
    ), listed AS (
    SELECT s.newest_seq, a.id, a.type, s.inbox_tab, a.task_id,
      coalesce(a.comment_id, CASE WHEN a.type IN ('taskAssignedToYou', 'taskDelegatedToYou', 'taskReturnedToYou') THEN (SELECT (e.data -> 'handoff' ->> 'id')::uuid FROM ${event} e WHERE e.seq = a.event_seq) END) AS comment_id,
      a.actor_id, a.pull_request_url, a.created_at,
      a.archived_at, a.emailed_at, s.unread, s.unread_mention, s.last_read_at,
      s.mention_comments[1] AS mention_comment_id,
      s.mention_comments[cardinality(s.mention_comments)] AS preview_comment_id,
      CASE WHEN s.snoozed THEN s.wakes_at END AS wakes_at
    FROM shown s JOIN active a ON a.task_id = s.task_id AND a.event_seq = s.newest_seq
    WHERE ${filter.includeSnoozed ? sql`true` : sql`NOT s.snoozed`}
      ${filter.unreadOnly ? sql`AND s.unread` : sql``}
      ${filter.holderMentionOnly ? sql`AND s.unread_mention AND EXISTS (${asked("s")})` : sql``}
      ${
        filter.beforeId
          ? sql`AND s.newest_seq < (SELECT event_seq FROM ${notification} WHERE id = ${filter.beforeId} AND user_id = ${reader.id})`
          : sql``
      }
    ORDER BY s.newest_seq DESC
    LIMIT ${filter.limit}
    )
    SELECT listed.*, asked.comment_id AS holder_mention_id, asked.created_at AS holder_mention_at
    FROM listed LEFT JOIN LATERAL (${asked("listed")}) asked ON true
    ORDER BY listed.newest_seq DESC`);
  return shownNotifications(
    db,
    rows.map((row) => InboxRow.parse(row)),
    caller,
  );
}

async function pullRequestMoves(
  db: Queryable,
  rows: readonly InboxRow[],
  reader: Reader,
) {
  const ids = rows.flatMap((row) =>
    row.type === "taskStatusChanged" && !row.actor_id ? [row.id] : [],
  );
  if (ids.length === 0) return new Map<NotificationId, never>();
  const { changes, createdAt } = taskChange;
  const { id, name, type, color } = status;
  const moves = await db
    .select({
      id: notification.id,
      url: sql<string>`${changes} -> 'pullRequest' ->> 'to'`,
      status: { id, name, type, color },
    })
    .from(notification)
    .innerJoin(task, eq(task.id, notification.taskId))
    .innerJoin(event, eq(event.seq, notification.eventSeq))
    .innerJoin(
      taskChange,
      and(
        eq(taskChange.taskId, task.id),
        sql`${createdAt} = (${event.data} -> 'object' ->> 'updatedAt')::timestamptz`,
        sql`${changes} ?& array['statusId', 'pullRequest']`,
      ),
    )
    .leftJoin(
      status,
      and(
        sql`${status.id} = (${changes} -> 'statusId' ->> 'to')::uuid`,
        visibleTo(reader, status.projectId),
      ),
    )
    .where(and(inArray(notification.id, ids), visibleTo(reader)));
  return new Map(moves.map(({ id, ...move }) => [id, move]));
}

const noExcerpt = { excerpt: "", text: "" };

export async function shownNotifications(
  db: Queryable,
  rows: readonly InboxRow[],
  reader: Reader,
): Promise<InboxGroup[]> {
  const commentIds = [
    ...new Set(
      rows.flatMap((row) =>
        [row.comment_id, row.preview_comment_id, row.holder_mention_id].filter(
          (id) => id !== null,
        ),
      ),
    ),
  ];
  const [tasks, actors, moves, comments] = await Promise.all([
    summaries(
      db,
      rows.map((row) => row.task_id),
      reader,
      true,
    ),
    actorRefs(
      db,
      rows.map((row) => row.actor_id),
    ),
    pullRequestMoves(db, rows, reader),
    commentIds.length === 0
      ? []
      : db
          .select({
            id: comment.id,
            body: comment.body,
            deletedAt: comment.deletedAt,
            author: {
              id: actor.id,
              kind: actor.kind,
              handle: actor.handle,
              displayName: actor.displayName,
            },
          })
          .from(comment)
          .innerJoin(task, eq(task.id, comment.taskId))
          .leftJoin(
            actor,
            and(eq(actor.id, comment.authorId), ne(actor.kind, "system")),
          )
          .where(and(inArray(comment.id, commentIds), visibleTo(reader))),
  ]);
  const excerpts = new Map(
    comments.map(({ id, body, deletedAt, author }) => [
      id,
      deletedAt
        ? null
        : {
            author,
            excerpt: {
              excerpt: body.slice(0, commentExcerptLength),
              text: lineExcerpt(body),
            },
          },
    ]),
  );
  return rows.map((row) => {
    const task = tasks.get(row.task_id);
    if (!task) return { id: row.id, shown: null };
    const move = moves.get(row.id);
    const url = row.pull_request_url ?? move?.url;
    const mention =
      row.holder_mention_id && excerpts.get(row.holder_mention_id);
    const preview =
      row.preview_comment_id && excerpts.get(row.preview_comment_id);
    const notice = Notification.parse({
      id: row.id,
      type: row.type,
      category: notificationCategoryOf[row.type],
      inboxTab: row.inbox_tab,
      createdAt: row.created_at.toISOString(),
      readAt: row.unread ? null : (row.last_read_at?.toISOString() ?? null),
      unreadMention: row.unread_mention,
      unreadMentionCommentId: row.mention_comment_id,
      ...(preview && {
        mentionPreview: {
          actor: preview.author,
          commentId: row.preview_comment_id,
          text: preview.excerpt.text,
        },
      }),
      holderMention: mention
        ? {
            commentId: row.holder_mention_id,
            at: row.holder_mention_at?.toISOString(),
            text: mention.excerpt.text,
          }
        : null,
      snoozedUntilAt: row.wakes_at?.toISOString() ?? null,
      archivedAt: row.archived_at?.toISOString() ?? null,
      emailedAt: row.emailed_at?.toISOString() ?? null,
      actor: (row.actor_id && actors.get(row.actor_id)) ?? null,
      task,
      waitingForYou:
        task.isWaiting === true && task.holderId === reader.actor.id,
      comment: row.comment_id
        ? {
            id: row.comment_id,
            ...(excerpts.get(row.comment_id)?.excerpt ?? noExcerpt),
          }
        : null,
      pullRequest: url
        ? (({ owner, name, number }) => ({
            url,
            repository: `${owner}/${name}`,
            number,
          }))(addressOf(url))
        : null,
      status: move?.status ?? null,
    });
    return { id: row.id, shown: { ...notice, task: withTeamId(notice.task) } };
  });
}

export type NamedNotification = { taskId: TaskId; eventSeq: number };

export async function namedNotification(
  db: Queryable,
  reader: Reader,
  id: NotificationId,
  { archived }: { archived: "allowed" | "refused" },
): Promise<NamedNotification | null> {
  const [row] = await db
    .select({ taskId: notification.taskId, eventSeq: notification.eventSeq })
    .from(notification)
    .innerJoin(task, eq(task.id, notification.taskId))
    .where(
      and(
        eq(notification.id, id),
        eq(notification.userId, reader.actor.id as ActorId),
        archived === "refused" ? isNull(notification.archivedAt) : undefined,
        visibleTo(reader),
      ),
    );
  return row ?? null;
}

export async function ownNotificationSeq(
  db: Queryable,
  reader: Actor,
  id: NotificationId,
): Promise<number | null> {
  const [row] = await db
    .select({ eventSeq: notification.eventSeq })
    .from(notification)
    .where(
      and(
        eq(notification.id, id),
        eq(notification.userId, reader.id as ActorId),
      ),
    );
  return row?.eventSeq ?? null;
}

function groupUpTo(reader: Actor, named: NamedNotification): SQL | undefined {
  return and(
    eq(notification.userId, reader.id as ActorId),
    eq(notification.taskId, named.taskId),
    lte(notification.eventSeq, named.eventSeq),
    isNull(notification.archivedAt),
  );
}

export async function updateGroup(
  db: Queryable,
  reader: Actor,
  named: NamedNotification,
  change: UpdateNotification,
): Promise<void> {
  if (change.read === undefined && change.snoozedUntilAt === undefined) return;
  await updateInIdOrder(db, groupUpTo(reader, named), {
    ...(change.read !== undefined && {
      readAt: change.read ? sql`coalesce(${notification.readAt}, now())` : null,
    }),
    ...(change.snoozedUntilAt !== undefined && {
      snoozedUntilAt:
        change.snoozedUntilAt === null ? null : new Date(change.snoozedUntilAt),
    }),
  });
}

export async function readAnsweredMentions(
  db: Queryable,
  answers: readonly {
    id: string;
    beforeSeq: number;
    resolver: string | null;
  }[],
): Promise<void> {
  if (answers.length === 0) return;
  const given = answers.map(
    ({ id, beforeSeq, resolver }) =>
      sql`(${id}::uuid, ${beforeSeq}::bigint, ${resolver}::uuid)`,
  );
  await updateInIdOrder(
    db,
    and(
      isNull(notification.readAt),
      sql`${notification.id} IN (
        WITH RECURSIVE answer AS (
          SELECT c.id, c.task_id, coalesce(given.resolver, c.author_id) AS author_id, c.parent_id, given.before_seq,
            c.parent_id IS NOT NULL OR given.resolver IS NOT NULL AS in_thread
          FROM (VALUES ${sql.join(given, sql`, `)}) given (id, before_seq, resolver)
          JOIN ${comment} c ON c.id = given.id
        ), line AS (
          SELECT id, parent_id, task_id FROM answer WHERE in_thread
          UNION SELECT up.id, up.parent_id, up.task_id
          FROM line JOIN ${comment} up ON up.id = line.parent_id
        ), thread AS (
          SELECT id AS root_id, id, task_id FROM line WHERE parent_id IS NULL
          UNION SELECT thread.root_id, reply.id, reply.task_id
          FROM thread JOIN ${comment} reply ON reply.task_id = thread.task_id AND reply.parent_id = thread.id
        ), answered AS (
          SELECT answer.author_id, answer.task_id, thread.root_id, max(answer.before_seq) AS before_seq
          FROM answer LEFT JOIN thread ON thread.id = answer.id AND answer.in_thread
          GROUP BY answer.author_id, answer.task_id, thread.root_id
        )
        SELECT n.id FROM answered JOIN ${notification} n
          ON n.user_id = answered.author_id AND n.task_id = answered.task_id AND n.event_seq < answered.before_seq
        WHERE n.archived_at IS NULL AND n.read_at IS NULL
          AND ${inArray(sql.raw("n.type"), mentionTypes)}
          AND (answered.root_id IS NULL OR EXISTS (
            SELECT 1 FROM thread WHERE thread.root_id = answered.root_id AND thread.id = n.comment_id)))`,
    ),
    { readAt: sql`now()` },
  );
}

export async function archiveGroup(
  db: Queryable,
  reader: Actor,
  named: NamedNotification,
): Promise<void> {
  await updateInIdOrder(db, groupUpTo(reader, named), archivedNow);
}

export async function restoreGroup(
  db: Queryable,
  reader: Reader,
  id: NotificationId,
  taskId: TaskId | undefined,
): Promise<void> {
  await updateInIdOrder(
    db,
    and(
      eq(notification.userId, reader.actor.id as ActorId),
      taskId
        ? eq(notification.taskId, taskId)
        : sql`EXISTS (SELECT 1 FROM ${task} WHERE ${task.id} = ${notification.taskId} AND ${readableBy(reader)})`,
      sql`${notification.archivedAt} = (SELECT named.archived_at FROM ${notification} named WHERE named.id = ${id})`,
    ),
    { archivedAt: null },
  );
}

function inTab(tab: InboxTab, eventSeq: number): SQL {
  const bound =
    tab === "priority" ? sql`AND held.event_seq <= ${eventSeq}` : sql``;
  const holdsPriority = sql`EXISTS (
    SELECT 1 FROM ${notification} held
    WHERE held.user_id = ${notification.userId}
      AND held.task_id = ${notification.taskId}
      AND held.archived_at IS NULL
      AND ${inArray(sql.raw("held.type"), priorityTypes)} ${bound})`;
  return tab === "priority" ? holdsPriority : not(holdsPriority);
}

function shownUpTo(
  reader: Reader,
  eventSeq: number,
  tab: InboxTab | undefined,
): SQL | undefined {
  return and(
    eq(notification.userId, reader.actor.id as ActorId),
    lte(notification.eventSeq, eventSeq),
    isNull(notification.archivedAt),
    sql`EXISTS (SELECT 1 FROM ${task} WHERE ${task.id} = ${notification.taskId} AND ${readableBy(reader)})`,
    sql`EXISTS (
      SELECT 1 FROM ${notification} awake_row
      WHERE awake_row.user_id = ${notification.userId}
        AND awake_row.task_id = ${notification.taskId}
        AND awake_row.archived_at IS NULL
        AND ${awake(sql.raw("awake_row.snoozed_until_at"))})`,
    tab && inTab(tab, eventSeq),
  );
}

export async function readTaskNotifications(
  db: Queryable,
  reader: Reader,
  taskId: TaskId,
  eventSeq: number,
): Promise<void> {
  await updateInIdOrder(
    db,
    and(
      shownUpTo(reader, eventSeq, undefined),
      eq(notification.taskId, taskId),
      isNull(notification.readAt),
      sql`NOT (${inArray(notification.type, mentionTypes)}
        AND (NOT ${awake(notification.snoozedUntilAt)} OR EXISTS (
        SELECT 1 FROM ${task} JOIN ${actor} ON ${actor.id} = ${task.holderId}
        WHERE ${task.id} = ${notification.taskId}
          AND ${actor.kind} = 'agent'
          AND ${notification.actorId} = ${actor.id})))`,
    ),
    { readAt: sql`now()` },
  );
}

export async function readAllUpTo(
  db: Queryable,
  reader: Reader,
  eventSeq: number,
  tab: InboxTab | undefined,
): Promise<void> {
  await updateInIdOrder(
    db,
    and(shownUpTo(reader, eventSeq, tab), isNull(notification.readAt)),
    { readAt: sql`now()` },
  );
}

export async function archiveReadUpTo(
  db: Database,
  reader: Reader,
  eventSeq: number,
  tab: InboxTab | undefined,
): Promise<{ id: NotificationId }[]> {
  return db.transaction(async (tx) => {
    const eligible = and(
      shownUpTo(reader, eventSeq, tab),
      sql`NOT EXISTS (
          SELECT 1 FROM ${notification} other
          WHERE other.user_id = ${notification.userId}
            AND other.task_id = ${notification.taskId}
            AND other.event_seq <= ${eventSeq}
            AND other.archived_at IS NULL
            AND other.read_at IS NULL
            AND ${awake(sql.raw("other.snoozed_until_at"))})`,
    );
    const locked = await lockInIdOrder(tx, eligible);
    if (!locked.length) return [];
    const ids = sql.param(locked.map(({ id }) => id));
    return tx
      .update(notification)
      .set(archivedNow)
      .where(and(eligible, sql`${notification.id} = ANY(${ids}::uuid[])`))
      .returning({ id: notification.id });
  });
}

export async function storedSettings(
  db: Queryable,
  userId: ActorId,
  lock?: "update",
): Promise<NotificationSettings> {
  const query = db
    .select()
    .from(notificationSettings)
    .where(eq(notificationSettings.userId, userId));
  const [row] = lock ? await query.for(lock) : await query;
  return row
    ? mergedSettings(defaultNotificationSettings, {
        notificationCategoryPreferences: row.categoryPreferences,
        notificationChannelPreferences: row.channelPreferences,
      })
    : defaultNotificationSettings;
}

export async function mergeSettings(
  db: Database,
  userId: ActorId,
  change: UpdateNotificationSettings,
): Promise<NotificationSettings> {
  return db.transaction(async (tx) => {
    if (asksForEmail(change)) {
      await lockNotificationFanOut(tx);
      await lockEmailOfPerson(tx, userId);
    }
    await tx
      .insert(notificationSettings)
      .values({
        userId,
        categoryPreferences:
          defaultNotificationSettings.notificationCategoryPreferences,
        channelPreferences:
          defaultNotificationSettings.notificationChannelPreferences,
      })
      .onConflictDoNothing();
    const stored = await storedSettings(tx, userId, "update");
    const merged = mergedSettings(stored, change);
    const gainingEmail = categoriesGainingEmail(stored, merged);
    if (gainingEmail.length > 0) {
      await skipEmailNotYetSent(tx, {
        userId,
        types: NotificationType.options.filter((type) =>
          gainingEmail.includes(notificationCategoryOf[type]),
        ),
      });
    }
    await tx
      .update(notificationSettings)
      .set({
        categoryPreferences: merged.notificationCategoryPreferences,
        channelPreferences: merged.notificationChannelPreferences,
      })
      .where(eq(notificationSettings.userId, userId));
    return merged;
  });
}

const liveUpdate = (caller: Reader) =>
  sql`EXISTS (SELECT 1 FROM ${outcomeUpdate} u WHERE u.id = ${outcomeNotice.outcomeUpdateId} AND u.deleted_at IS NULL AND ${canReadOutcome(caller, sql`u.outcome_id`)})`;
const iso = (col: string) =>
  sql`to_char(${sql.raw(col)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

async function readNotices(db: Queryable, query: SQL) {
  const { rows } = await db.execute<{ i: object; u: object; b: string }>(query);
  return rows.map(({ i, u, b }) => {
    const update = {
      ...u,
      excerpt: b.slice(0, commentExcerptLength),
      text: lineExcerpt(b),
    };
    return OutcomeNotice.parse({ ...i, update });
  });
}

const noticeSelect = (from: SQL, where: SQL) => sql`
  SELECT jsonb_build_object('id', n.id, 'kind', n.kind, 'createdAt', ${iso("n.created_at")},
      'readAt', ${iso("n.read_at")}, 'archivedAt', ${iso("n.archived_at")},
      'outcome', jsonb_build_object('id', o.id, 'name', o.name)) AS i,
    jsonb_build_object('id', u.id, 'health', u.health, 'author',
      CASE WHEN a.id IS NOT NULL THEN jsonb_build_object('id', a.id, 'kind', a.kind, 'handle', a.handle, 'displayName', a.display_name) END) AS u,
    u.body AS b
  FROM ${from}
  JOIN ${outcomeUpdate} u ON u.id = n.outcome_update_id AND u.deleted_at IS NULL
  JOIN ${outcome} o ON o.id = u.outcome_id
  LEFT JOIN ${actor} a ON a.id = u.author_id AND a.kind <> 'system'
  ${where}`;

export const listOutcomeNotices = (db: Queryable, caller: Reader) =>
  readNotices(
    db,
    noticeSelect(
      sql`${outcomeNotice} n`,
      sql`WHERE n.user_id = ${caller.actor.id} AND n.archived_at IS NULL AND (SELECT ${canReadOutcome(caller, sql`o.id`)}) ORDER BY n.created_at DESC, n.id DESC LIMIT 100`,
    ),
  );

export async function updateOutcomeNotice(
  db: Queryable,
  caller: Reader,
  id: OutcomeNoticeId,
  p: { read?: boolean | undefined; archived?: boolean | undefined },
) {
  const set = (v: boolean | undefined, c: string) =>
    v ? sql`coalesce(${sql.raw(c)}, now())` : sql.raw(v === false ? "NULL" : c);
  const [row] = await readNotices(
    db,
    sql`WITH n AS (
      UPDATE ${outcomeNotice} SET read_at = ${set(p.read, "read_at")}, archived_at = ${set(p.archived, "archived_at")}
      WHERE id = ${id} AND user_id = ${caller.actor.id} AND ${liveUpdate(caller)}
      RETURNING *
    ) ${noticeSelect(sql`n`, sql``)}`,
  );
  return row ?? null;
}

export async function readAllOutcomeNotices(
  db: Queryable,
  caller: Reader,
  through: OutcomeNoticeId,
) {
  const { rows } = await db.execute<{ found: boolean }>(sql`
    WITH b AS (SELECT created_at, id FROM ${outcomeNotice} WHERE id = ${through} AND user_id = ${caller.actor.id} AND ${liveUpdate(caller)}),
    m AS (UPDATE ${outcomeNotice} SET read_at = now() FROM b
      WHERE user_id = ${caller.actor.id} AND archived_at IS NULL AND read_at IS NULL
        AND (${outcomeNotice.createdAt}, ${outcomeNotice.id}) <= (b.created_at, b.id) AND ${liveUpdate(caller)})
    SELECT EXISTS (SELECT 1 FROM b) AS found`);
  return rows[0]?.found === true;
}
