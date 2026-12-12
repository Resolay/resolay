import { EventRetentionDays, LocalLogin } from "@resolay/schema";
import { z } from "zod";
import type { Queryable } from "./client.ts";
import { workspace } from "./schema.ts";

export const WorkspaceSettings = z.object({
  localLogin: LocalLogin.default("all"),
  eventRetentionDays: EventRetentionDays.default(90),
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettings>;

export const defaultWorkspaceSettings = WorkspaceSettings.parse({});

export type WorkspaceRow = {
  name: string;
  agentGuidance: string | null;
  settings: WorkspaceSettings;
};

export async function readWorkspace(
  db: Queryable,
): Promise<WorkspaceRow | null> {
  const [row] = await db
    .select({
      name: workspace.name,
      agentGuidance: workspace.agentGuidance,
      settings: workspace.settings,
    })
    .from(workspace);
  return row
    ? { ...row, settings: WorkspaceSettings.parse(row.settings) }
    : null;
}

export async function updateWorkspaceSettings(
  db: Queryable,
  change: Partial<WorkspaceSettings>,
): Promise<WorkspaceSettings> {
  const current = await readWorkspace(db);
  const settings = WorkspaceSettings.parse({ ...current?.settings, ...change });
  await db.update(workspace).set({ settings });
  return settings;
}
