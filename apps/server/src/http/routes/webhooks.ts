import { randomBytes } from "node:crypto";
import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createWebhookRoute,
  deleteWebhookRoute,
  getWebhookRoute,
  listDeliveriesRoute,
  listWebhooksRoute,
  type ProjectId,
  pingWebhookRoute,
  replayWebhookRoute,
  rotateWebhookSecretRoute,
  updateWebhookRoute,
  type WebhookCustomHeadersInput,
  WebhookDelivery,
  WebhookSubscription,
  type WebhookWithSecret,
} from "@resolay/schema";
import { and, asc, desc, eq, gt, lt, lte, min, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { actsAsWorkspaceAdmin, isWorkspaceAdmin } from "../../auth/scopes.ts";
import { credentialsOpenTo, managesCredentials } from "../../db/agents.ts";
import type { Queryable, Transaction } from "../../db/client.ts";
import { one } from "../../db/client.ts";
import { holdMembership } from "../../db/held-teams.ts";
import { lockUserAccount } from "../../db/locks.ts";
import {
  activeTeam,
  projectFor,
  reachesEveryTeam,
  readsTeam,
  visitsPublicTeams,
} from "../../db/projects.ts";
import {
  event,
  project,
  projectMember,
  webhookDelivery,
  webhookSubscription,
} from "../../db/schema.ts";
import {
  findUserRow,
  holdsAdminRole,
  holdsOwnerFlag,
  toUser,
} from "../../db/users.ts";
import {
  type EgressAllowList,
  hostOf,
  resolveAllowed,
  schemeAllowed,
} from "../../events/egress.ts";
import {
  headSeq,
  newEvent,
  notifyEvents,
  transactWithEvents,
} from "../../events/log.ts";
import {
  matchableColumns,
  outsideDeletedTeams,
  subscriptionMatches,
} from "../../events/matching.ts";
import { matchableOf } from "../../events/viewer.ts";
import { openedOrNull, type SecretKey, seal } from "../../secret-box.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize, type Caller, holdScope } from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";
import { withTeamBody } from "../team-input.ts";

type SubscriptionRow = typeof webhookSubscription.$inferSelect;

export function toSubscription(row: SubscriptionRow): WebhookSubscription {
  const ofAgent = row.ownerKind === "agent";
  return WebhookSubscription.parse({
    ...row,
    resource: ofAgent ? "agent" : row.resource,
    filter: {
      ...row.filter,
      ...(row.teamId && { projectIds: [row.teamId] }),
      involvesOwner: ofAgent,
    },
    createdAt: row.createdAt.toISOString(),
  });
}

const replayBatch = 1000;

function newSecret(): string {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

function sealHeaders(
  secretKey: SecretKey,
  headers: WebhookCustomHeadersInput,
): SubscriptionRow["customHeaders"] {
  return headers.map(({ name, value }) => ({
    name,
    sealedValue: seal(secretKey, value).toString("base64"),
  }));
}

export function destinationUpdate(
  secretKey: SecretKey,
  url: string,
  customHeaders: WebhookCustomHeadersInput | undefined,
) {
  return {
    url,
    customHeaders: customHeaders
      ? sealHeaders(secretKey, customHeaders)
      : sql`CASE WHEN ${webhookSubscription.url} = ${url} THEN ${webhookSubscription.customHeaders} ELSE '[]' END`,
  };
}

export async function insertSubscription(
  tx: Transaction,
  secretKey: SecretKey,
  {
    customHeaders = [],
    ...values
  }: Pick<
    SubscriptionRow,
    "ownerId" | "ownerKind" | "url" | "description" | "filter"
  > &
    Partial<Pick<SubscriptionRow, "resource" | "teamId">> & {
      customHeaders?: WebhookCustomHeadersInput | undefined;
    },
): Promise<WebhookWithSecret> {
  const secret = newSecret();
  const row = one(
    await tx
      .insert(webhookSubscription)
      .values({
        ...values,
        customHeaders: sealHeaders(secretKey, customHeaders),
        signingSecret: seal(secretKey, secret),
        fanoutSeq: await headSeq(tx),
        lastMatchedSeq: 0,
      })
      .returning(),
  );
  return { ...toSubscription(row), secret };
}

export async function urlAllowed(
  allow: EgressAllowList,
  url: string,
): Promise<boolean> {
  const parsed = new URL(url);
  return schemeAllowed(allow, parsed) && resolveAllowed(allow, hostOf(parsed));
}

function authorizeWebhooks(c: Context<AppEnv>) {
  const auth = authorize(c, "webhooks:manage");
  return auth.caller ? authorize(c, "read") : auth;
}

type WebhookCaller = Caller & { heldTeams?: ProjectId[] };

type WebhookScope = { teamId: ProjectId | null } | { webhookId: string };

async function targetOfWebhook(tx: Transaction, id: string) {
  const { teamId, ownerId, ownerKind } = webhookSubscription;
  const [row] = await tx
    .select({ teamId, ownerId, ownerKind })
    .from(webhookSubscription)
    .where(eq(webhookSubscription.id, id));
  return {
    teamId: row?.teamId ?? null,
    agentId: row?.ownerKind === "agent" ? row.ownerId : null,
  };
}

async function holdWebhookCaller(
  tx: Transaction,
  caller: Caller,
  scope: WebhookScope,
): Promise<WebhookCaller> {
  await lockUserAccount(tx, caller.actor.id, "share");
  const row = await findUserRow(tx, caller.actor.id);
  if (!row || row.deactivatedAt !== null) {
    throw new HTTPException(403);
  }
  const { teamId, agentId } =
    "teamId" in scope
      ? { ...scope, agentId: null }
      : await targetOfWebhook(tx, scope.webhookId);
  const teamIds = teamId ? [teamId] : [];
  const heldTeams = await holdMembership(tx, teamIds, caller.actor.id);
  const stillAdmin = isWorkspaceAdmin(caller.actor) && row.role === "admin";
  const user = toUser(row);
  const held: WebhookCaller = stillAdmin
    ? { ...caller, heldTeams, actor: user, owner: row.owner }
    : {
        ...caller,
        heldTeams,
        actor: { ...user, role: "member", workspaceRole: "member" },
        owner: false,
        authority: "member",
      };
  if (agentId && actsAsWorkspaceAdmin(held) && !held.owner) {
    const open = await managesCredentials(tx, held, agentId, "lock");
    if (!open) return { ...held, authority: "member" };
  }
  return held;
}

function ownedBy(caller: WebhookCaller) {
  const { id } = caller.actor;
  const { resource, teamId, ownerId, ownerKind } = webhookSubscription;
  const actsAsAdmin = actsAsWorkspaceAdmin(caller);
  const asAdmin = actsAsAdmin ? holdsAdminRole(id) : sql<boolean>`false`;
  const asTeamManager = sql`exists (select 1 from ${projectMember} where ${and(
    eq(projectMember.projectId, teamId),
    eq(projectMember.actorId, id),
    caller.heldTeams && readsTeam(caller, teamId, "joined", caller.heldTeams),
    or(eq(projectMember.role, "admin"), asAdmin),
  )})`;
  return (
    or(
      actsAsAdmin
        ? and(
            eq(resource, "legacy"),
            caller.owner
              ? holdsOwnerFlag(id)
              : and(
                  holdsAdminRole(id),
                  or(
                    eq(ownerId, id),
                    and(
                      eq(ownerKind, "agent"),
                      credentialsOpenTo(caller, ownerId),
                    ),
                  ),
                ),
          )
        : undefined,
      and(eq(resource, "workspace"), asAdmin),
      and(
        eq(resource, "team"),
        activeTeam(teamId),
        or(reachesEveryTeam(caller), asTeamManager),
      ),
    ) ?? sql<boolean>`false`
  );
}

async function findOwned(db: Queryable, caller: WebhookCaller, id: string) {
  const [row] = await db
    .select()
    .from(webhookSubscription)
    .where(and(eq(webhookSubscription.id, id), ownedBy(caller)));
  return row ?? null;
}

export function registerWebhookRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, secretKey, egressAllow }: AppDependencies,
): void {
  app.openapi(listWebhooksRoute, async (c) => {
    const auth = authorizeWebhooks(c);
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await db
      .select()
      .from(webhookSubscription)
      .where(
        and(
          ownedBy(auth.caller),
          start.after ? gt(webhookSubscription.id, start.after) : undefined,
        ),
      )
      .orderBy(asc(webhookSubscription.id))
      .limit(limit + 1);
    return c.json(pageOf(rows, limit, toSubscription), 200);
  });

  const createWithTeam = withTeamBody(
    createWebhookRoute,
    "projectIds",
    "teamIds",
    "filter",
  );
  app.openapi(createWithTeam, async (c) => {
    const auth = authorizeWebhooks(c);
    if ("denied" in auth) return auth.denied;
    const { caller } = auth;
    const { teamId = null, ...request } = c.req.valid("json");
    const ofTeam = request.resource === "team";
    if (!ofTeam && !actsAsWorkspaceAdmin(caller)) {
      return problem(c, "forbidden");
    }
    if (!(await urlAllowed(egressAllow, request.url))) {
      return problem(c, "egress-blocked");
    }
    const created = await db.transaction(async (tx) => {
      const held: WebhookCaller = ofTeam
        ? await holdWebhookCaller(tx, caller, { teamId })
        : await holdScope(tx, caller);
      const reader = teamId
        ? { ...held, visits: await visitsPublicTeams(tx, caller) }
        : held;
      const team =
        teamId &&
        (await projectFor(
          tx,
          reader,
          eq(project.id, teamId),
          "manage",
          held.heldTeams,
        ));
      if (team && "problem" in team) return team;
      return insertSubscription(tx, secretKey, {
        ...request,
        teamId,
        ownerId: held.actor.id,
        ownerKind: held.actor.kind,
      });
    });
    if ("problem" in created) {
      return problem(c, created.problem, {
        detail: "The team is gone, or you may not manage its webhooks.",
      });
    }
    return c.json(created, 201);
  });

  app.openapi(getWebhookRoute, async (c) => {
    const auth = authorizeWebhooks(c);
    if ("denied" in auth) return auth.denied;
    const row = await findOwned(db, auth.caller, c.req.valid("param").id);
    if (!row) return problem(c, "not-found");
    return c.json(toSubscription(row), 200);
  });

  const updateWithTeam = withTeamBody(
    updateWebhookRoute,
    "projectIds",
    "teamIds",
    "filter",
  );
  app.openapi(updateWithTeam, async (c) => {
    const auth = authorizeWebhooks(c);
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    const { url, customHeaders, ...settings } = change;
    if (url && !(await urlAllowed(egressAllow, url))) {
      return problem(c, "egress-blocked");
    }
    const teams = settings.filter?.projectIds ?? [];
    const row = await db.transaction(async (tx) => {
      const caller = await holdWebhookCaller(tx, auth.caller, {
        webhookId: id,
      });
      if (Object.keys(change).length === 0) {
        return findOwned(tx, caller, id);
      }
      const kept = teams.length > 0 && (await findOwned(tx, caller, id));
      if (kept === null) return null;
      if (kept && kept.resource !== "legacy" && settings.filter) {
        if (teams.some((team) => team.toLowerCase() !== kept.teamId)) {
          return "team-filter" as const;
        }
        settings.filter.projectIds = [];
      }
      const [updated] = await tx
        .update(webhookSubscription)
        .set({
          ...settings,
          ...(url && destinationUpdate(secretKey, url, customHeaders)),
        })
        .where(and(eq(webhookSubscription.id, id), ownedBy(caller)))
        .returning();
      return updated;
    });
    if (row === "team-filter") {
      const sent: { filter: object } = await c.req.json();
      return problem(c, "validation", {
        errors: [
          {
            in: "body" as const,
            pointer: `/filter/${"teamIds" in sent.filter ? "teamIds" : "projectIds"}`,
            detail: "A team or workspace webhook takes no team filter.",
          },
        ],
      });
    }
    if (!row) return problem(c, "not-found");
    return c.json(toSubscription(row), 200);
  });

  app.openapi(deleteWebhookRoute, async (c) => {
    const auth = authorizeWebhooks(c);
    if ("denied" in auth) return auth.denied;
    const deleted = await db.transaction(async (tx) => {
      const id = c.req.valid("param").id;
      const caller = await holdWebhookCaller(tx, auth.caller, {
        webhookId: id,
      });
      return tx
        .delete(webhookSubscription)
        .where(and(eq(webhookSubscription.id, id), ownedBy(caller)))
        .returning({ id: webhookSubscription.id });
    });
    if (deleted.length === 0) return problem(c, "not-found");
    return c.body(null, 204);
  });

  app.openapi(rotateWebhookSecretRoute, async (c) => {
    const auth = authorizeWebhooks(c);
    if ("denied" in auth) return auth.denied;
    const secret = newSecret();
    const row = await db.transaction(async (tx) => {
      const id = c.req.valid("param").id;
      const caller = await holdWebhookCaller(tx, auth.caller, {
        webhookId: id,
      });
      const [current] = await tx
        .select({
          id: webhookSubscription.id,
          signingSecret: webhookSubscription.signingSecret,
        })
        .from(webhookSubscription)
        .where(and(eq(webhookSubscription.id, id), ownedBy(caller)))
        .for("update");
      if (!current) return null;
      const opens = openedOrNull(secretKey, current.signingSecret) !== null;
      return one(
        await tx
          .update(webhookSubscription)
          .set({
            signingSecret: seal(secretKey, secret),
            previousSecret: opens
              ? sql`${webhookSubscription.signingSecret}`
              : null,
            secretRotatedAt: sql`now()`,
          })
          .where(eq(webhookSubscription.id, current.id))
          .returning(),
      );
    });
    if (!row) return problem(c, "not-found");
    return c.json({ ...toSubscription(row), secret }, 200);
  });

  app.openapi(listDeliveriesRoute, async (c) => {
    const auth = authorizeWebhooks(c);
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const { limit, beforeSeq } = c.req.valid("query");
    if (!(await findOwned(db, auth.caller, id))) return problem(c, "not-found");
    const rows = await db
      .select()
      .from(webhookDelivery)
      .where(
        and(
          eq(webhookDelivery.subscriptionId, id),
          beforeSeq === undefined
            ? undefined
            : lt(webhookDelivery.eventSeq, beforeSeq),
        ),
      )
      .orderBy(desc(webhookDelivery.eventSeq))
      .limit(limit);
    const data = rows.map((row) =>
      WebhookDelivery.parse({
        ...row,
        nextAttemptAt: row.nextAttemptAt.toISOString(),
      }),
    );
    return c.json({ data }, 200);
  });

  app.openapi(replayWebhookRoute, async (c) => {
    const auth = authorizeWebhooks(c);
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const { fromSeq, toSeq } = c.req.valid("json");
    const subscription = await db.transaction(async (tx) =>
      findOwned(
        tx,
        await holdWebhookCaller(tx, auth.caller, { webhookId: id }),
        id,
      ),
    );
    if (!subscription) return problem(c, "not-found");
    const [oldest] = await db.select({ seq: min(event.seq) }).from(event);
    if (oldest?.seq == null || fromSeq < oldest.seq) {
      return problem(c, "events-pruned", { oldestSeq: oldest?.seq ?? null });
    }
    const matchable = await matchableOf(db, subscription);
    let queued = 0;
    let after = fromSeq - 1;
    for (;;) {
      const events = await db
        .select(matchableColumns)
        .from(event)
        .where(
          and(
            gt(event.seq, after),
            toSeq === undefined ? undefined : lte(event.seq, toSeq),
            outsideDeletedTeams(),
          ),
        )
        .orderBy(asc(event.seq))
        .limit(replayBatch);
      const last = events.at(-1);
      if (!last) break;
      after = last.seq;
      const matching = events.filter((row) =>
        subscriptionMatches(matchable, row),
      );
      if (matching.length === 0) continue;
      const replayed = await db.transaction(async (tx) => {
        const held = await holdWebhookCaller(tx, auth.caller, {
          webhookId: id,
        });
        const [kept] = await tx
          .select({ id: webhookSubscription.id })
          .from(webhookSubscription)
          .where(and(eq(webhookSubscription.id, id), ownedBy(held)))
          .for("key share");
        if (!kept) return false;
        await tx
          .insert(webhookDelivery)
          .values(
            matching.map((row) => ({
              subscriptionId: id,
              eventSeq: row.seq,
              prevSeq: null,
            })),
          )
          .onConflictDoUpdate({
            target: [webhookDelivery.subscriptionId, webhookDelivery.eventSeq],
            set: {
              state: "pending",
              attempt: 0,
              nextAttemptAt: sql`now()`,
              lastStatus: null,
              lastError: null,
            },
          });
        return true;
      });
      if (!replayed) {
        if (queued > 0) await notifyEvents(db);
        return problem(c, "not-found");
      }
      queued += matching.length;
    }
    if (queued > 0) await notifyEvents(db);
    return c.json({ queued }, 202);
  });

  app.openapi(pingWebhookRoute, async (c) => {
    const auth = authorizeWebhooks(c);
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const { result, seqs } = await transactWithEvents(db, async (tx) => {
      const caller = await holdWebhookCaller(tx, auth.caller, {
        webhookId: id,
      });
      const subscription = await findOwned(tx, caller, id);
      if (!subscription) return { result: false, events: [] };
      return {
        result: true,
        events: [
          newEvent(
            "webhook.ping",
            auth.caller.actor,
            { type: "webhook", id },
            { object: { id } },
          ),
        ],
      };
    });
    const [seq] = seqs;
    if (!result || seq === undefined) return problem(c, "not-found");
    return c.json({ seq }, 202);
  });
}
