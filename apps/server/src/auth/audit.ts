import type { AuditEntryType } from "@resolay/schema";
import type { Queryable } from "../db/client.ts";
import { authAudit } from "../db/schema.ts";
import type { ClientInfo } from "./sessions.ts";

export const auditRetentionDays = 90;

export type AuditRecord = {
  action: AuditEntryType;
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
