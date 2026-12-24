import type { AuditEntryType } from "@resolay/schema";
import { type SQL, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { authAudit, workspace } from "../db/schema.ts";
import { defaultWorkspaceSettings } from "../db/workspace.ts";
import type { ClientInfo } from "./sessions.ts";

export const auditCutoff = sql`now() - make_interval(hours => 24 * coalesce(
  (SELECT (${workspace.settings} ->> 'auditRetentionDays')::int FROM ${workspace}),
  ${defaultWorkspaceSettings.auditRetentionDays}))`;

export type AuditRecord = {
  action: AuditEntryType;
  at?: SQL | undefined;
  userId?: string | null;
  providerId?: string | null;
  client?: ClientInfo;
  detail?: Record<string, unknown>;
} & (
  | { outcome: "success"; actorId: string | null }
  | { outcome: "failure" | "denied"; actorId?: never }
);

export async function audit(db: Queryable, entry: AuditRecord): Promise<void> {
  await db.insert(authAudit).values({
    at: entry.at ?? sql`clock_timestamp()`,
    action: entry.action,
    outcome: entry.outcome,
    actorId: entry.actorId ?? null,
    userId: entry.userId ?? null,
    providerId: entry.providerId ?? null,
    ip: entry.client?.ip ?? null,
    userAgent: entry.client?.userAgent ?? null,
    detail: entry.detail ?? {},
  });
}
