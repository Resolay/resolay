import type { OpenAPIHono } from "@hono/zod-openapi";
import { listEventsRoute } from "@resolay/schema";
import { and, asc, gt, min } from "drizzle-orm";
import { outcomeVisibility } from "../../db/outcome-visibility.ts";
import { event, eventLogHead } from "../../db/schema.ts";
import { toEvent } from "../../events/log.ts";
import {
  shownTo,
  typePatternCondition,
  visibleCondition,
} from "../../events/matching.ts";
import { viewerOf } from "../../events/viewer.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize } from "../caller.ts";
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
    const { after, types, limit } = c.req.valid("query");
    const page = await db.transaction(
      async (tx) => {
        const viewer = await viewerOf(tx, auth.caller.actor.id);
        const visible = visibleCondition(viewer);
        const [head] = await tx
          .select({ lastSeq: eventLogHead.lastSeq })
          .from(eventLogHead);
        const [oldest] = await tx.select({ seq: min(event.seq) }).from(event);
        const rows = await tx
          .select()
          .from(event)
          .where(
            and(
              gt(event.seq, after),
              visible,
              typePatternCondition(event.type, types),
            ),
          )
          .orderBy(asc(event.seq))
          .limit(limit);
        const visibleOutcome = await outcomeVisibility(tx, auth.caller);
        return {
          data: rows.map((row) =>
            shownTo(viewer, toEvent(row), visibleOutcome),
          ),
          lastRow: rows.at(-1),
          headSeq: head?.lastSeq ?? 0,
          oldestSeq: oldest?.seq ?? null,
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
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
}
