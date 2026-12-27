import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ConnectionEvent,
  listConnectionEventsRoute,
  listEventsRoute,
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
    const { after, types, limit, changesOnly, refreshViews } =
      c.req.valid("query");
    const page = await db.transaction(
      async (tx) => {
        const viewer = await viewerOfCaller(tx, auth.caller);
        const visible = visibleCondition(viewer);
        const teams = [...viewer.projectIds, ...viewer.publicProjectIds];
        const previous = sql`${event.data}->'previous'`;
        const refresh =
          changesOnly === "true" && refreshViews === "true" && viewer.active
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
        const asked = and(
          gt(event.seq, after),
          visible && or(visible, refresh),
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
          const next = tx.select({ seq: event.seq }).from(event).where(asked);
          const changed =
            pruned || (await next.orderBy(asc(event.seq)).limit(1)).length > 0;
          return { data: [], lastSeq: headSeq, changed };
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
        const events = rows.map(toEvent);
        const shown = (reads: Parameters<typeof shownTo>[3]) =>
          events.map((entry) => shownTo(viewer, entry, visibleOutcome, reads));
        const neighbours = new Set<TaskId>();
        let data = shown((id) => {
          neighbours.add(id);
          return false;
        });
        if (neighbours.size > 0) {
          const located = await tx
            .select({ id: task.id, teamId: task.projectId })
            .from(task)
            .where(inArray(task.id, [...neighbours]));
          const teamNow = new Map(located.map((row) => [row.id, row.teamId]));
          data = shown((id, teamId) => teamNow.get(id) === teamId);
        }
        return {
          data,
          lastRow: rows.at(-1),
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
