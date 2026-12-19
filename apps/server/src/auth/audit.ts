import type { AuditEntryType } from "@resolay/schema";
import type { Queryable } from "../db/client.ts";
import { type AuthOutcome, authAudit } from "../db/schema.ts";

export type AuditEntry = {
  action: AuditEntryType;
  outcome: AuthOutcome;
  userId?: string | null;
  providerId?: string | null;
  ip?: string | null;
  detail?: Record<string, unknown>;
};

export async function audit(db: Queryable, entry: AuditEntry): Promise<void> {
  await db.insert(authAudit).values({
    action: entry.action,
    outcome: entry.outcome,
    userId: entry.userId ?? null,
    providerId: entry.providerId ?? null,
    ip: entry.ip ?? null,
    detail: entry.detail ?? {},
  });
}
