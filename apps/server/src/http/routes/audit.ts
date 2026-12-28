import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type ActorSummary,
  AuditEntry,
  type AuditEntryQuery,
  AuditEntryType,
  auditEntryTypes,
  listAuditEntriesRoute,
  listAuditEntryTypesRoute,
  TeamLifecycleAuditMetadata,
} from "@resolay/schema";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { auditCutoff } from "../../auth/audit.ts";
import type { Queryable } from "../../db/client.ts";
import { actorSummaries, toActorSummary } from "../../db/projects.ts";
import { actor, authAudit } from "../../db/schema.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeOwner } from "../caller.ts";
import { decodeCursor, pageOf, unknownCursor } from "../pagination.ts";
import { problem } from "../problem.ts";

const signIns: AuditEntryType[] = ["login", "ssoLogin"];
const retained = gte(authAudit.at, auditCutoff);

function auditRows(db: Queryable) {
  return db
    .select({
      id: authAudit.id,
      type: authAudit.action,
      createdAt: sql<string>`to_char(${authAudit.at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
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

function auditFilters(query: AuditEntryQuery) {
  return and(
    query.type.length > 0 ? inArray(authAudit.action, query.type) : undefined,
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
  );
}

type AuditRow = Awaited<ReturnType<typeof auditRows>>[number];

export async function actorsOf(
  rows: Pick<AuditRow, "actorId">[],
  limit: number,
  lookup: (ids: string[]) => Promise<ActorSummary[]>,
): Promise<Map<string, ActorSummary>> {
  const ids = [
    ...new Set(
      rows
        .slice(0, limit)
        .flatMap((row) => (row.actorId === null ? [] : [row.actorId])),
    ),
  ];
  if (ids.length === 0) return new Map();
  const found = await lookup(ids);
  return new Map(found.map((row) => [row.id, row]));
}

function toAuditEntry(
  row: AuditRow,
  actors: Map<string, ActorSummary>,
): AuditEntry {
  return AuditEntry.parse({
    id: row.id,
    type: row.type,
    createdAt: row.createdAt,
    actor: row.actorId === null ? null : (actors.get(row.actorId) ?? null),
    ...(row.type === "teamPurge" &&
      row.actorId !== null && { systemActorId: row.actorId }),
    ip: row.ip,
    metadata:
      row.type === "teamDelete" ||
      row.type === "teamRestore" ||
      row.type === "teamPurge"
        ? {
            ...TeamLifecycleAuditMetadata.parse(row.detail),
            outcome: row.outcome,
          }
        : {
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
  app.get(listAuditEntriesRoute.path, async (c, next) => {
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    return next();
  });

  app.openapi(listAuditEntriesRoute, async (c) => {
    const query = c.req.valid("query");
    const start = decodeCursor(query.cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const after = start.after?.toLowerCase() ?? null;
    const filters = auditFilters(query);
    const rows = await auditRows(db)
      .where(
        and(
          retained,
          after === null
            ? undefined
            : sql`(${authAudit.at}, ${authAudit.id}) <= (SELECT ${authAudit.at}, ${authAudit.id} FROM ${authAudit} WHERE ${authAudit.id} = ${after} AND ${retained})`,
          after !== null && filters
            ? or(eq(authAudit.id, after), filters)
            : filters,
        ),
      )
      .orderBy(desc(authAudit.at), desc(authAudit.id))
      .limit(query.limit + (after === null ? 1 : 2));
    if (after !== null && rows.shift()?.id !== after) {
      return problem(c, "validation", { errors: [unknownCursor] });
    }
    const actors = await actorsOf(rows, query.limit, async (ids) =>
      (
        await actorSummaries(db).where(
          and(inArray(actor.id, ids), ne(actor.kind, "system")),
        )
      ).map(toActorSummary),
    );
    return c.json(
      pageOf(rows, query.limit, (row) => toAuditEntry(row, actors)),
      200,
    );
  });

  app.openapi(listAuditEntryTypesRoute, (c) => {
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    const data = AuditEntryType.options.map((type) => ({
      type,
      description: auditEntryTypes[type],
    }));
    return c.json({ data }, 200);
  });
}
