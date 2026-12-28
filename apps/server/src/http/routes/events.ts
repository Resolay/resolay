import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ConnectionEvent,
  listConnectionEventsRoute,
  listEventsRoute,
  TaskIdentifier,
} from "@resolay/schema";
import {
  and,
  arrayContains,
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
  event,
  eventLogHead,
  notificationFanout,
  oauthGrant,
  project,
  task,
} from "../../db/schema.ts";
import { readableBy } from "../../db/tasks.ts";
import { toEvent } from "../../events/log.ts";
import {
  shownTo,
  shownWithNeighbours,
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
    const { after, types, limit, involves, changesOnly } = c.req.valid("query");
    const page = await db.transaction(
      async (tx) => {
        const viewer = await viewerOfCaller(tx, auth.caller);
        const teams = [...viewer.projectIds, ...viewer.publicProjectIds];
        const previous = sql`${event.data}->'previous'`;
        const refresh =
          changesOnly === "true" && viewer.active
            ? or(
                and(
                  eq(event.type, "actor.updated"),
                  sql`${previous} ? 'displayName'`,
                ),
                teams.length
                  ? and(
                      eq(event.type, "task.updated"),
                      inArray(sql<string>`${previous}->>'projectId'`, teams),
                    )
                  : undefined,
              )
            : undefined;
        const involvesMe =
          involves === "me"
            ? or(
                arrayContains(event.involvedActorIds, [viewer.id]),
                arrayContains(event.notifiedActorIds, [viewer.id]),
              )
            : undefined;
        const asked = and(
          gt(event.seq, after),
          visibleCondition(viewer, refresh),
          typePatternCondition(event.type, types),
          involvesMe,
        );
        const [head] = await tx
          .select({ lastSeq: eventLogHead.lastSeq })
          .from(eventLogHead);
        const [oldest] = await tx.select({ seq: min(event.seq) }).from(event);
        const headSeq = head?.lastSeq ?? 0;
        const oldestSeq = oldest?.seq ?? null;
        if (changesOnly === "true") {
          const pruned = prunedPast(after, oldestSeq, headSeq);
          const next = tx.select({ seq: event.seq }).from(event).where(asked);
          const changed =
            pruned || (await next.orderBy(asc(event.seq)).limit(1)).length > 0;
          if (after === headSeq) return { data: [], lastSeq: headSeq, changed };
          const fresh = sql`${event.occurredAt} >= now() - interval '1 minute'`;
          const [pending] = await tx
            .select({
              seq: sql`(
                select case when ${fresh} then ${event.seq} else (
                  select min(${event.seq}) filter (where ${event.seq} > ${notificationFanout.fanoutSeq})
                  from ${event} where ${fresh}
                ) end
                from ${event} where ${event.seq} > ${notificationFanout.fanoutSeq}
                order by ${event.seq} limit 1
              )`.mapWith(event.seq),
            })
            .from(notificationFanout);
          const cap = pending?.seq == null ? headSeq : pending.seq - 1;
          const lastSeq = after > headSeq ? cap : Math.max(after, cap);
          return { data: [], lastSeq, changed };
        }
        const rows = await tx
          .select({
            event,
            taskKey: project.key,
            taskNumber: task.number,
            taskProjectId: task.projectId,
            taskTeamPublic: sql<boolean>`${project.visibility} = 'public'`,
            taskTeamDeleted: isNotNull(project.deletedAt),
          })
          .from(event)
          .leftJoin(task, eq(task.id, event.taskId))
          .leftJoin(project, eq(project.id, task.projectId))
          .where(asked)
          .orderBy(asc(event.seq))
          .limit(limit);
        const visibleOutcome = await outcomeVisibility(tx, {
          ...auth.caller,
          visits: viewer.publicProjectIds.size > 0,
        });
        const events = rows.map((row) => {
          const entry = toEvent(row.event);
          const canReadTask =
            row.taskKey !== null &&
            row.taskNumber !== null &&
            row.taskProjectId !== null &&
            !row.taskTeamDeleted &&
            (viewer.isOwner ||
              viewer.projectIds.has(row.taskProjectId) ||
              (row.taskTeamPublic &&
                viewer.publicProjectIds.has(row.taskProjectId)));
          return canReadTask
            ? {
                ...entry,
                taskIdentifier: TaskIdentifier.parse(
                  `${row.taskKey}-${row.taskNumber}`,
                ),
              }
            : entry;
        });
        const data = await shownWithNeighbours(tx, (locate) =>
          events.map((entry) => shownTo(viewer, entry, visibleOutcome, locate)),
        );
        return {
          data,
          lastRow: rows.at(-1)?.event,
          headSeq,
          oldestSeq,
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    if (page.changed !== undefined) return c.json(page, 200);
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
