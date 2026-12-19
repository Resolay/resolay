import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type ActorSummary,
  AuditEntry,
  AuditEntryType,
  auditEntryTypes,
  listAuditEntriesRoute,
  listAuditEntryTypesRoute,
} from "@resolay/schema";
import { and, desc, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import type { Queryable } from "../../db/client.ts";
import { actorSummaries, toActorSummary } from "../../db/projects.ts";
import { actor, authAudit } from "../../db/schema.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeHuman } from "../caller.ts";
import { decodeCursor, pageOf, unknownCursor } from "../pagination.ts";
import { problem } from "../problem.ts";

const signIns: AuditEntryType[] = ["login", "ssoLogin"];

function auditRows(db: Queryable) {
  return db
    .select({
      id: authAudit.id,
      type: authAudit.action,
      at: authAudit.at,
      outcome: authAudit.outcome,
      actorId: authAudit.actorId,
      userId: authAudit.userId,
      providerId: authAudit.providerId,
      ip: sql<string | null>`host(${authAudit.ip})`,
      userAgent: authAudit.userAgent,
      detail: authAudit.detail,
    })
    .from(authAudit);
}

async function entryExists(db: Queryable, id: string): Promise<boolean> {
  const found = await db
    .select({ id: authAudit.id })
    .from(authAudit)
    .where(eq(authAudit.id, id));
  return found.length > 0;
}

type AuditRow = Awaited<ReturnType<typeof auditRows>>[number];

async function actorsOf(
  db: Queryable,
  rows: AuditRow[],
): Promise<Map<string, ActorSummary>> {
  const ids = rows.flatMap((row) =>
    row.actorId === null ? [] : [row.actorId],
  );
  const found = await actorSummaries(db).where(inArray(actor.id, ids));
  return new Map(found.map((row) => [row.id, toActorSummary(row)]));
}

function toAuditEntry(
  row: AuditRow,
  actors: Map<string, ActorSummary>,
): AuditEntry {
  return AuditEntry.parse({
    id: row.id,
    type: row.type,
    createdAt: row.at.toISOString(),
    actor: row.actorId === null ? null : (actors.get(row.actorId) ?? null),
    ip: row.ip,
    metadata: {
      ...row.detail,
      outcome: row.outcome,
      ...(row.userId !== null &&
        row.userId !== row.actorId && { userId: row.userId }),
      ...(row.providerId !== null && { providerId: row.providerId }),
    },
    requestInformation:
      row.userAgent === null ? null : { userAgent: row.userAgent },
  });
}

export function registerAuditRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(listAuditEntriesRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const query = c.req.valid("query");
    const start = decodeCursor(query.cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    if (start.after !== null && !(await entryExists(db, start.after))) {
      return problem(c, "validation", { errors: [unknownCursor] });
    }
    const rows = await auditRows(db)
      .where(
        and(
          query.type.length > 0
            ? inArray(authAudit.action, query.type)
            : undefined,
          query.actorId === undefined
            ? undefined
            : eq(authAudit.actorId, query.actorId),
          query.ip === undefined ? undefined : eq(authAudit.ip, query.ip),
          query.createdAfter === undefined
            ? undefined
            : sql`${authAudit.at} > ${query.createdAfter}::timestamptz`,
          query.createdBefore === undefined
            ? undefined
            : sql`${authAudit.at} < ${query.createdBefore}::timestamptz`,
          query.hideSignIns
            ? or(
                notInArray(authAudit.action, signIns),
                ne(authAudit.outcome, "success"),
              )
            : undefined,
          start.after === null
            ? undefined
            : sql`(${authAudit.at}, ${authAudit.id}) < (SELECT ${authAudit.at}, ${authAudit.id} FROM ${authAudit} WHERE ${authAudit.id} = ${start.after})`,
        ),
      )
      .orderBy(desc(authAudit.at), desc(authAudit.id))
      .limit(query.limit + 1);
    const actors = await actorsOf(db, rows);
    return c.json(
      pageOf(rows, query.limit, (row) => toAuditEntry(row, actors)),
      200,
    );
  });

  app.openapi(listAuditEntryTypesRoute, (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const data = AuditEntryType.options.map((type) => ({
      type,
      description: auditEntryTypes[type],
    }));
    return c.json({ data }, 200);
  });
}
