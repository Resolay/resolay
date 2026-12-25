import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  getWorkspaceRoute,
  updateWorkspaceRoute,
  type Workspace,
} from "@resolay/schema";
import { audit } from "../../auth/audit.ts";
import type { Queryable } from "../../db/client.ts";
import { workspace } from "../../db/schema.ts";
import { readWorkspace, updateWorkspaceSettings } from "../../db/workspace.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorize,
  authorizeHuman,
  authorizeOwner,
  clientInfo,
  holdScope,
} from "../caller.ts";

const auditedSettings = [
  ["auditRetentionDays", "auditRetentionChange"],
  ["teamCreation", "teamCreationChange"],
] as const;

async function shownWorkspace(db: Queryable): Promise<Workspace> {
  const row = await readWorkspace(db);
  if (!row) throw new Error("The workspace is not set up");
  return {
    name: row.name,
    agentGuidance: row.agentGuidance,
    eventRetentionDays: row.settings.eventRetentionDays,
    auditRetentionDays: row.settings.auditRetentionDays,
    passwordSignIn: row.settings.passwordSignIn,
    teamCreation: row.settings.teamCreation,
  };
}

export function registerWorkspaceRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(getWorkspaceRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    return c.json(await shownWorkspace(db), 200);
  });

  app.openapi(updateWorkspaceRoute, async (c) => {
    const change = c.req.valid("json");
    const ownerOnly = Object.keys(change).some(
      (field) => field !== "agentGuidance",
    );
    const auth = ownerOnly ? authorizeOwner(c) : authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { eventRetentionDays, auditRetentionDays, teamCreation, ...columns } =
      change;
    const updated = await db.transaction(async (tx) => {
      await readWorkspace(tx, { lock: "update" });
      await holdScope(tx, auth.caller);
      if (Object.keys(columns).length > 0) {
        await tx.update(workspace).set(columns);
      }
      if (eventRetentionDays !== undefined) {
        await updateWorkspaceSettings(tx, { eventRetentionDays });
      }
      for (const [setting, action] of auditedSettings) {
        const to = change[setting];
        if (to === undefined) continue;
        const current = await readWorkspace(tx, { lock: "update" });
        const from = current?.settings[setting];
        if (from === to) continue;
        await updateWorkspaceSettings(tx, { [setting]: to });
        await audit(tx, {
          action,
          outcome: "success",
          actorId: auth.user.id,
          userId: auth.user.id,
          client: clientInfo(c),
          detail: { from, to },
        });
      }
      return shownWorkspace(tx);
    });
    return c.json(updated, 200);
  });
}
