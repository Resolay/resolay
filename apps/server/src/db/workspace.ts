import {
  AuditRetentionDays,
  EventRetentionDays,
  PasswordSignIn,
  TeamCreation,
} from "@resolay/schema";
import { z } from "zod";
import type { Queryable } from "./client.ts";
import { workspace } from "./schema.ts";

export const WorkspaceSettings = z.object({
  oauthClientPolicy: z.enum(["any", "registeredOnly"]).catch("any"),
  passwordSignIn: PasswordSignIn.default(true),
  eventRetentionDays: EventRetentionDays.default(90),
  auditRetentionDays: AuditRetentionDays.default(90),
  teamCreation: TeamCreation.default("everyone").catch("admins"),
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettings>;

export const defaultWorkspaceSettings = WorkspaceSettings.parse({});

export type WorkspaceRow = {
  name: string;
  agentGuidance: string | null;
  settings: WorkspaceSettings;
};

export type WorkspaceLock = { lock?: "update" | "share" };

export async function readWorkspace(
  db: Queryable,
  { lock }: WorkspaceLock = {},
): Promise<WorkspaceRow | null> {
  const query = db
    .select({
      name: workspace.name,
      agentGuidance: workspace.agentGuidance,
      settings: workspace.settings,
    })
    .from(workspace);
  const [row] = lock ? await query.for(lock) : await query;
  return row
    ? { ...row, settings: WorkspaceSettings.parse(row.settings) }
    : null;
}

export async function updateWorkspaceSettings(
  db: Queryable,
  change: Partial<WorkspaceSettings>,
): Promise<WorkspaceSettings> {
  const current = await readWorkspace(db, { lock: "update" });
  const settings = WorkspaceSettings.parse({ ...current?.settings, ...change });
  await db.update(workspace).set({ settings });
  return settings;
}
