import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ConnectionEvent,
  listConnectionEventsRoute,
  listEventsRoute,
  type ProjectId,
  type TaskId,
} from "@resolay/schema";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  min,
  or,
  sql,
} from "drizzle-orm";
import { auditCutoff } from "../../auth/audit.ts";
import { liveGrant } from "../../auth/oauth/grant-access.ts";
import { outcomeVisibility } from "../../db/outcome-visibility.ts";
import { reachesEveryTeam, visitsPublicTeams } from "../../db/projects.ts";
import {
  connectionEvent,
  dependency,
  event,
  eventLogHead,
  oauthGrant,
  task,
} from "../../db/schema.ts";
import { readableBy } from "../../db/tasks.ts";
import { toEvent } from "../../events/log.ts";
import {
  shownTo,
  typePatternCondition,
  visibleCondition,
} from "../../events/matching.ts";
import { viewerOfCaller } from "../../events/viewer.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize, authorizeHuman } from "../caller.ts";
import { decodeCursor, pageOf, unknownCursor } from "../pagination.ts";
import { problem } from "../problem.ts";

export function prunedPast(
  after: number,
  oldestKeptSeq: number | null,
  headSeq: number,
): boolean {
  const firstKept = oldestKeptSeq ?? headSeq + 1;
  return after + 1 < firstKept;
}

export function registerEventRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(listEventsRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const { after, types, limit, changesOnly } = c.req.valid("query");
    const page = await db.transaction(
      async (tx) => {
        const viewer = await viewerOfCaller(tx, auth.caller);
        const asked = and(
          gt(event.seq, after),
          visibleCondition(viewer),
          typePatternCondition(event.type, types),
        );
        const [head] = await tx
          .select({ lastSeq: eventLogHead.lastSeq })
          .from(eventLogHead);
        const [oldest] = await tx.select({ seq: min(event.seq) }).from(event);
        const headSeq = head?.lastSeq ?? 0;
        const oldestSeq = oldest?.seq ?? null;
        if (changesOnly === "true") {
          const pruned = prunedPast(after, oldestSeq, headSeq);
          const end = { data: [], lastSeq: headSeq };
          if (pruned) return { ...end, changed: true };
          const previous = sql`${event.data}->'previous'`;
          const parent = sql`${event.data}->'object'->>'parentId'`;
          const movedFrom = sql<
            string | null
          >`case when ${event.type} = 'task.updated' then ${previous}->>'projectId' end`;
          const { isOwner, projectIds, publicProjectIds } = viewer;
          const relatedTeam = isOwner
            ? sql`true`
            : sql`${task.projectId} = any(${sql.param([...projectIds, ...publicProjectIds])}::uuid[])`;
          const blocksReadableTask = sql`exists (
            select 1 from ${dependency} join ${task} on ${task.id} = ${dependency.blockedId}
            where ${dependency.blockerId} = ${event.taskId} and ${relatedTeam})`;
          const rows = await tx
            .selectDistinct({
              teamId: event.projectId,
              movedFrom,
              broad: sql<boolean>`case
              when ${event.type} in ('project.updated', 'project.member_added', 'project.member_removed',
                'status.updated', 'status.deleted', 'dependency.created', 'dependency.deleted') then true
              when ${event.type} = 'task.created' then ${parent} is not null
              when ${event.type} = 'task.updated' then
                ${previous} ? 'parentId' or
                (${previous} ? 'statusId' and (${parent} is not null or ${blocksReadableTask})) or
                (${movedFrom} is not null and exists (
                  select 1 from ${task} where ${task.parentId} = ${event.taskId} and ${relatedTeam}))
              else false end`,
            })
            .from(event)
            .where(asked);
          const reads = (id: string | null): id is ProjectId =>
            !!id && (isOwner || projectIds.has(id) || publicProjectIds.has(id));
          const teams = new Set<ProjectId>();
          for (const { broad, teamId, movedFrom } of rows) {
            if (broad || !reads(teamId)) return { ...end, changed: true };
            teams.add(teamId);
            if (reads(movedFrom)) teams.add(movedFrom);
          }
          return teams.size
            ? { ...end, changed: true, changedTeamIds: [...teams].sort() }
            : { ...end, changed: false };
        }
        const rows = await tx
          .select()
          .from(event)
          .where(asked)
          .orderBy(asc(event.seq))
          .limit(limit);
        const visibleOutcome = await outcomeVisibility(tx, {
          ...auth.caller,
          visits: viewer.publicProjectIds.size > 0,
        });
        const shown = (reads: Parameters<typeof shownTo>[3]) =>
          rows.map((row) =>
            shownTo(viewer, toEvent(row), visibleOutcome, reads),
          );
        const neighbours = new Set<TaskId>();
        shown((id) => !neighbours.add(id));
        const located = await tx
          .select({ id: task.id, teamId: task.projectId })
          .from(task)
          .where(inArray(task.id, [...neighbours]));
        const teamNow = new Map(located.map((row) => [row.id, row.teamId]));
        return {
          data: shown((id, teamId) => teamNow.get(id) === teamId),
          lastRow: rows.at(-1),
          headSeq,
          oldestSeq,
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    if ("changed" in page) return c.json(page, 200);
    if (prunedPast(after, page.oldestSeq, page.headSeq)) {
      return problem(c, "events-pruned", { oldestSeq: page.oldestSeq });
    }
    const lastRow = page.lastRow;
    const lastSeq =
      lastRow && page.data.length === limit
        ? lastRow.seq
        : Math.max(after, page.headSeq);
    return c.json(
      {
        data: page.data,
        lastSeq,
      },
      200,
    );
  });

  app.openapi(listConnectionEventsRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { taskId, cursor, limit } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const { after } = start;
    const caller = {
      ...auth.caller,
      visits: await visitsPublicTeams(db, auth.caller),
    };
    const visible = or(
      reachesEveryTeam(caller),
      sql`exists (select 1 from ${task} where ${task.id} = ${connectionEvent.taskId} and ${readableBy(caller)})`,
    );
    const [last] =
      after === null
        ? []
        : await db
            .select({ seq: connectionEvent.seq })
            .from(connectionEvent)
            .where(
              and(
                eq(connectionEvent.eventId, after),
                gte(connectionEvent.occurredAt, auditCutoff),
                visible,
              ),
            );
    if (after !== null && !last) {
      return problem(c, "validation", { errors: [unknownCursor] });
    }
    const rows = await db
      .select({
        id: connectionEvent.eventId,
        type: connectionEvent.type,
        occurredAt: connectionEvent.occurredAt,
        actor: { id: connectionEvent.actorId, kind: connectionEvent.actorKind },
        subject: {
          type: connectionEvent.subjectType,
          id: connectionEvent.subjectId,
        },
        taskId: connectionEvent.taskId,
        connection: connectionEvent.connection,
        active: isNotNull(oauthGrant.id),
      })
      .from(connectionEvent)
      .leftJoin(
        oauthGrant,
        and(
          sql`${oauthGrant.id} = (${connectionEvent.connection}->>'grantId')::uuid`,
          liveGrant,
        ),
      )
      .where(
        and(
          gte(connectionEvent.occurredAt, auditCutoff),
          visible,
          taskId === undefined ? undefined : eq(connectionEvent.taskId, taskId),
          last && lt(connectionEvent.seq, last.seq),
        ),
      )
      .orderBy(desc(connectionEvent.seq))
      .limit(limit + 1);
    return c.json(
      pageOf(rows, limit, ({ active, ...row }) =>
        ConnectionEvent.parse({
          ...row,
          occurredAt: row.occurredAt.toISOString(),
          connection: {
            ...row.connection,
            agentId: row.connection.agentId ?? null,
            active,
          },
        }),
      ),
      200,
    );
  });
}
