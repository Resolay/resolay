import type { AuditEntryType } from "@resolay/schema";
import { type SQL, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { authAudit } from "../db/schema.ts";
import type { ClientInfo } from "./sessions.ts";

const auditRetentionHours = 90 * 24;
export const auditCutoff = sql`now() - make_interval(hours => ${auditRetentionHours})`;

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
    at: entry.action === "setup" ? sql`statement_timestamp()` : undefined,
    action: entry.action,
    at: entry.at,
    outcome: entry.outcome,
    actorId: entry.actorId ?? null,
    userId: entry.userId ?? null,
    providerId: entry.providerId ?? null,
    ip: entry.client?.ip ?? null,
    userAgent: entry.client?.userAgent ?? null,
    detail: entry.detail ?? {},
  });
}
