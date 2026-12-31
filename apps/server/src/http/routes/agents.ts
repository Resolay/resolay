import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type Agent,
  AgentOAuthGrant,
  createAgentRoute,
  deleteAgentWebhookRoute,
  getAgentRoute,
  getAgentWebhookRoute,
  listAgentOAuthGrantsRoute,
  listAgentsRoute,
  listAgentTokensRoute,
  revokeAgentOAuthGrantRoute,
  revokeAgentTokenRoute,
  rotateAgentSecretRoute,
  setAgentWebhookRoute,
  updateAgentRoute,
} from "@resolay/schema";
import { and, asc, eq, gt, lt, sql } from "drizzle-orm";
import { liveGrants, revokeGrant } from "../../auth/oauth/grants.ts";
import {
  activeTokensOf,
  revokeToken,
  toAgentToken,
} from "../../auth/tokens.ts";
import {
  agentsQuery,
  createAgent,
  findAgent,
  lockAgentForChange,
  managesCredentials,
  rotateAgentSecret,
  toAgent,
} from "../../db/agents.ts";
import { one } from "../../db/client.ts";
import { deactivateActor } from "../../db/deactivation.ts";
import {
  actor,
  agent,
  oauthGrant,
  webhookSubscription,
} from "../../db/schema.ts";
import { actorChanged, actorCreated } from "../../events/actor-events.ts";
import { transactWithEvents } from "../../events/log.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeHuman,
  authorizeSession,
  clientInfo,
  holdScope,
} from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";
import {
  destinationUpdate,
  insertSubscription,
  toSubscription,
  urlAllowed,
} from "./webhooks.ts";

function credentialRefusal({ owner }: { owner: boolean }) {
  return owner ? ("forbidden" as const) : ("workspace-owner-required" as const);
}

type Refusal = "not-found" | ReturnType<typeof credentialRefusal>;

export function registerAgentRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, secretKey, egressAllow }: AppDependencies,
): void {
  app.openapi(listAgentsRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await agentsQuery(db)
      .where(start.after ? gt(actor.id, start.after) : undefined)
      .orderBy(asc(actor.id))
      .limit(limit + 1);
    return c.json(pageOf(rows, limit, toAgent), 200);
  });

  app.openapi(createAgentRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { user } = auth;
    const request = c.req.valid("json");
    const { result } = await transactWithEvents<
      Awaited<ReturnType<typeof createAgent>>
    >(db, async (tx) => {
      await holdScope(tx, auth.caller);
      const created = await createAgent(tx, user.id, request);
      return created === "handle-taken"
        ? { result: created, events: [] }
        : { result: created, events: [actorCreated(user, created.agent)] };
    });
    if (result === "handle-taken") return problem(c, "handle-taken");
    return c.json({ ...result.agent, clientSecret: result.clientSecret }, 201);
  });

  app.openapi(getAgentRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const found = await findAgent(db, c.req.valid("param").id);
    if (!found) return problem(c, "not-found");
    return c.json(found, 200);
  });

  app.openapi(updateAgentRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const { displayName, description, deactivated } = c.req.valid("json");
    const { result } = await transactWithEvents<Agent | Refusal>(
      db,
      async (tx) => {
        const caller = await holdScope(tx, auth.caller);
        const before = await lockAgentForChange(tx, id);
        if (!before) return { result: "not-found", events: [] };
        if (
          deactivated === false &&
          before.deactivatedAt !== null &&
          !(await managesCredentials(tx, caller, id, "lock"))
        ) {
          return { result: credentialRefusal(caller), events: [] };
        }
        if (displayName !== undefined) {
          await tx.update(actor).set({ displayName }).where(eq(actor.id, id));
        }
        if (description !== undefined) {
          await tx
            .update(agent)
            .set({ description })
            .where(eq(agent.actorId, id));
        }
        const returned =
          deactivated === true
            ? await deactivateActor(tx, before, {
                by: auth.user.id,
                from: clientInfo(c),
              })
            : [];
        if (deactivated === false) {
          await tx
            .update(actor)
            .set({ deactivatedAt: null })
            .where(eq(actor.id, id));
        }
        const after = toAgent(
          one(await agentsQuery(tx).where(eq(agent.actorId, id))),
        );
        return {
          result: after,
          events: [...actorChanged(auth.user, before, after), ...returned],
        };
      },
    );
    if (typeof result === "string") return problem(c, result);
    return c.json(result, 200);
  });

  app.openapi(listAgentTokensRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const found = await findAgent(db, c.req.valid("param").id);
    if (!found) return problem(c, "not-found");
    const rows = await activeTokensOf(db, found.id, {
      after: start.after,
      limit,
    });
    return c.json(pageOf(rows, limit, toAgentToken), 200);
  });

  app.openapi(rotateAgentSecretRoute, async (c) => {
    const auth = authorizeSession(c, "admin");
    if ("denied" in auth) return auth.denied;
    const rotated = await db.transaction(async (tx) => {
      const caller = await holdScope(tx, auth.caller);
      const found = await lockAgentForChange(tx, c.req.valid("param").id);
      if (!found) return "not-found";
      return (await managesCredentials(tx, caller, found.id, "lock"))
        ? rotateAgentSecret(tx, found.id)
        : credentialRefusal(caller);
    });
    if (typeof rotated === "string") return problem(c, rotated);
    return c.json(rotated, 200);
  });

  app.openapi(revokeAgentTokenRoute, async (c) => {
    const auth = authorizeSession(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id, tokenId } = c.req.valid("param");
    const revoked = await db.transaction(async (tx) => {
      await holdScope(tx, auth.caller);
      const found = await findAgent(tx, id);
      return found !== null && revokeToken(tx, found.id, tokenId);
    });
    if (!revoked) return problem(c, "not-found");
    return c.body(null, 204);
  });

  app.openapi(listAgentOAuthGrantsRoute, async (c) => {
    const auth = authorizeSession(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const found = await findAgent(db, c.req.valid("param").id);
    if (!found) return problem(c, "not-found");
    const rows = await liveGrants(
      db,
      and(
        eq(oauthGrant.agentId, found.id),
        start.after ? lt(oauthGrant.id, start.after) : undefined,
      ),
      limit + 1,
    );
    return c.json(
      pageOf(rows, limit, (row) => AgentOAuthGrant.parse(row)),
      200,
    );
  });

  app.openapi(revokeAgentOAuthGrantRoute, async (c) => {
    const auth = authorizeSession(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id, grantId } = c.req.valid("param");
    const revoked = await revokeGrant(
      db,
      grantId,
      eq(oauthGrant.agentId, id),
      { by: auth.user.id, from: clientInfo(c) },
      (tx) => holdScope(tx, auth.caller),
    );
    if (!revoked) return problem(c, "not-found");
    return c.body(null, 204);
  });

  app.openapi(getAgentWebhookRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const found = await findAgent(db, c.req.valid("param").id);
    if (!found) return problem(c, "not-found");
    if (!(await managesCredentials(db, auth.caller, found.id, "read"))) {
      return problem(c, credentialRefusal(auth.caller));
    }
    const [row] = await db
      .select()
      .from(webhookSubscription)
      .where(eq(webhookSubscription.ownerId, found.id));
    if (!row) return problem(c, "not-found");
    return c.json(toSubscription(row), 200);
  });

  app.openapi(setAgentWebhookRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { url, customHeaders } = c.req.valid("json");
    if (!(await urlAllowed(egressAllow, url))) {
      return problem(c, "egress-blocked");
    }
    const set = await db.transaction(async (tx) => {
      const caller = await holdScope(tx, auth.caller);
      const found = await lockAgentForChange(tx, c.req.valid("param").id);
      if (!found) return "not-found";
      if (!(await managesCredentials(tx, caller, found.id, "lock"))) {
        return credentialRefusal(caller);
      }
      const [changed] = await tx
        .update(webhookSubscription)
        .set({
          ...destinationUpdate(secretKey, url, customHeaders),
          disabledReason: sql`CASE WHEN ${webhookSubscription.disabledReason} = 'paused' THEN 'paused' END`,
        })
        .where(eq(webhookSubscription.ownerId, found.id))
        .returning();
      if (changed) return { changed: toSubscription(changed) };
      const created = await insertSubscription(tx, secretKey, {
        ownerId: found.id,
        ownerKind: "agent",
        url,
        description: "",
        filter: { types: [], projectIds: [] },
        customHeaders,
      });
      return { created };
    });
    if (typeof set === "string") return problem(c, set);
    return "created" in set
      ? c.json(set.created, 201)
      : c.json(set.changed, 200);
  });

  app.openapi(deleteAgentWebhookRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const refusal = await db.transaction(async (tx) => {
      const caller = await holdScope(tx, auth.caller);
      const found = await findAgent(tx, c.req.valid("param").id);
      if (!found) return "not-found";
      if (!(await managesCredentials(tx, caller, found.id, "lock"))) {
        return credentialRefusal(caller);
      }
      const deleted = await tx
        .delete(webhookSubscription)
        .where(eq(webhookSubscription.ownerId, found.id))
        .returning({ id: webhookSubscription.id });
      return deleted.length === 0 ? "not-found" : null;
    });
    if (refusal) return problem(c, refusal);
    return c.body(null, 204);
  });
}
