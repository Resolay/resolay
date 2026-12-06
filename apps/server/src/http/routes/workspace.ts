import type { OpenAPIHono } from "@hono/zod-openapi";
import { getWorkspaceRoute, updateWorkspaceRoute } from "@resolay/schema";
import { one } from "../../db/client.ts";
import { workspace } from "../../db/schema.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize, authorizeHuman } from "../caller.ts";

const shown = { name: workspace.name, agentGuidance: workspace.agentGuidance };

export function registerWorkspaceRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(getWorkspaceRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    return c.json(one(await db.select(shown).from(workspace)), 200);
  });

  app.openapi(updateWorkspaceRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const change = c.req.valid("json");
    const updated =
      Object.keys(change).length === 0
        ? await db.select(shown).from(workspace)
        : await db.update(workspace).set(change).returning(shown);
    return c.json(one(updated), 200);
  });
}
