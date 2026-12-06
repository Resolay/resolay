import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type Agent,
  createAgentRoute,
  createAgentTokenRoute,
  deleteAgentWebhookRoute,
  getAgentRoute,
  getAgentWebhookRoute,
  listAgentsRoute,
  listAgentTokensRoute,
  revokeAgentTokenRoute,
  setAgentWebhookRoute,
  updateAgentRoute,
} from "@resolay/schema";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { grantScopes, scopesHeldBy } from "../../auth/scopes.ts";
import {
  activeTokensOf,
  createToken,
  revokeToken,
  toAccessToken,
} from "../../auth/tokens.ts";
import { agentsQuery, createAgent, toAgent } from "../../db/agents.ts";
import { one, type Queryable } from "../../db/client.ts";
import { deactivateActor } from "../../db/deactivation.ts";
import { actor, agent, webhookSubscription } from "../../db/schema.ts";
import { actorChanged, actorCreated } from "../../events/actor-events.ts";
import { transactWithEvents } from "../../events/log.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeHuman,
  authorizeSession,
  type Caller,
} from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";
import { insertSubscription, toSubscription, urlAllowed } from "./webhooks.ts";

function managedBy(caller: Caller) {
  return caller.scopes.has("admin")
    ? undefined
    : eq(agent.ownerId, caller.actor.id);
}

async function managedAgent(
  db: Queryable,
  caller: Caller,
  id: string,
  { lock = false } = {},
): Promise<Agent | null> {
  const query = agentsQuery(db).where(
    and(eq(agent.actorId, id), managedBy(caller)),
  );
  const [row] = lock
    ? await query.for("no key update", { of: actor })
    : await query;
  return row ? toAgent(row) : null;
}

export function registerAgentRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, secretKey, egressAllow }: AppDependencies,
): void {
  app.openapi(listAgentsRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await agentsQuery(db)
      .where(
        and(
          managedBy(auth.caller),
          start.after ? gt(actor.id, start.after) : undefined,
        ),
      )
      .orderBy(asc(actor.id))
      .limit(limit + 1);
    return c.json(pageOf(rows, limit, toAgent), 200);
  });

  app.openapi(createAgentRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { user } = auth;
    const request = c.req.valid("json");
    const { result } = await transactWithEvents<Agent | "handle-taken">(
      db,
      async (tx) => {
        const created = await createAgent(tx, user.id, request);
        return created === "handle-taken"
          ? { result: created, events: [] }
          : { result: created, events: [actorCreated(user, created)] };
      },
    );
    if (result === "handle-taken") return problem(c, "handle-taken");
    return c.json(result, 201);
  });

  app.openapi(getAgentRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const found = await managedAgent(db, auth.caller, c.req.valid("param").id);
    if (!found) return problem(c, "not-found");
    return c.json(found, 200);
  });

  app.openapi(updateAgentRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const { displayName, description, deactivated } = c.req.valid("json");
    const { result } = await transactWithEvents<Agent | null>(
      db,
      async (tx) => {
        const before = await managedAgent(tx, auth.caller, id, { lock: true });
        if (!before) return { result: null, events: [] };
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
          deactivated === true ? await deactivateActor(tx, before) : [];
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
    if (!result) return problem(c, "not-found");
    return c.json(result, 200);
  });

  app.openapi(listAgentTokensRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const managed = await managedAgent(
      db,
      auth.caller,
      c.req.valid("param").id,
    );
    if (!managed) return problem(c, "not-found");
    const rows = await activeTokensOf(db, managed.id, {
      after: start.after,
      limit,
    });
    return c.json(pageOf(rows, limit, toAccessToken), 200);
  });

  app.openapi(createAgentTokenRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const managed = await managedAgent(
      db,
      auth.caller,
      c.req.valid("param").id,
    );
    if (!managed) return problem(c, "not-found");
    const request = c.req.valid("json");
    const grant = grantScopes(scopesHeldBy("agent"), request.scopes);
    if (!grant.granted) {
      return problem(c, "scope-exceeds-agent", { missing: grant.missing });
    }
    const created = await createToken(db, managed, {
      ...request,
      scopes: grant.scopes,
    });
    return c.json(created, 201);
  });

  app.openapi(revokeAgentTokenRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { id, tokenId } = c.req.valid("param");
    const managed = await managedAgent(db, auth.caller, id);
    if (!managed || !(await revokeToken(db, managed.id, tokenId))) {
      return problem(c, "not-found");
    }
    return c.body(null, 204);
  });

  app.openapi(getAgentWebhookRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const managed = await managedAgent(
      db,
      auth.caller,
      c.req.valid("param").id,
    );
    if (!managed) return problem(c, "not-found");
    const [row] = await db
      .select()
      .from(webhookSubscription)
      .where(eq(webhookSubscription.ownerId, managed.id));
    if (!row) return problem(c, "not-found");
    return c.json(toSubscription(row), 200);
  });

  app.openapi(setAgentWebhookRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { url } = c.req.valid("json");
    if (!(await urlAllowed(egressAllow, url))) {
      return problem(c, "egress-blocked");
    }
    const set = await db.transaction(async (tx) => {
      const managed = await managedAgent(
        tx,
        auth.caller,
        c.req.valid("param").id,
        { lock: true },
      );
      if (!managed) return null;
      const [changed] = await tx
        .update(webhookSubscription)
        .set({
          url,
          disabledReason: sql`CASE WHEN ${webhookSubscription.disabledReason} = 'paused' THEN 'paused' END`,
        })
        .where(eq(webhookSubscription.ownerId, managed.id))
        .returning();
      if (changed) return { changed: toSubscription(changed) };
      const created = await insertSubscription(tx, secretKey, {
        ownerId: managed.id,
        ownerKind: "agent",
        url,
        description: "",
        filter: { types: [], projectIds: [] },
      });
      return { created };
    });
    if (!set) return problem(c, "not-found");
    return "created" in set
      ? c.json(set.created, 201)
      : c.json(set.changed, 200);
  });

  app.openapi(deleteAgentWebhookRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const managed = await managedAgent(
      db,
      auth.caller,
      c.req.valid("param").id,
    );
    if (!managed) return problem(c, "not-found");
    const deleted = await db
      .delete(webhookSubscription)
      .where(eq(webhookSubscription.ownerId, managed.id))
      .returning({ id: webhookSubscription.id });
    if (deleted.length === 0) return problem(c, "not-found");
    return c.body(null, 204);
  });
}
