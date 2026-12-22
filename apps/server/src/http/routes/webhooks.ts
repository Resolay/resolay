import { randomBytes } from "node:crypto";
import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createWebhookRoute,
  deleteWebhookRoute,
  getWebhookRoute,
  listDeliveriesRoute,
  listWebhooksRoute,
  pingWebhookRoute,
  replayWebhookRoute,
  rotateWebhookSecretRoute,
  updateWebhookRoute,
  type WebhookCustomHeaderInput,
  WebhookDelivery,
  WebhookSubscription,
  type WebhookWithSecret,
} from "@resolay/schema";
import { and, asc, desc, eq, gt, lt, lte, min, sql } from "drizzle-orm";
import { canManageWorkspace } from "../../auth/scopes.ts";
import type { Queryable, Transaction } from "../../db/client.ts";
import { one } from "../../db/client.ts";
import {
  event,
  webhookDelivery,
  webhookSubscription,
} from "../../db/schema.ts";
import {
  customHeadersAfter,
  sealCustomHeaders,
} from "../../events/custom-headers.ts";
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
  subscriptionMatches,
} from "../../events/matching.ts";
import { viewerOf } from "../../events/viewer.ts";
import { type SecretKey, seal } from "../../secret-box.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize, type Caller } from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";
import { withTeamBody } from "../team-input.ts";

type SubscriptionRow = typeof webhookSubscription.$inferSelect;

export function toSubscription(row: SubscriptionRow): WebhookSubscription {
  return WebhookSubscription.parse({
    ...row,
    filter: { ...row.filter, involvesOwner: row.ownerKind === "agent" },
    customHeaders: row.customHeaders.map(({ name }) => ({ name })),
    createdAt: row.createdAt.toISOString(),
  });
}

const replayBatch = 1000;

function newSecret(): string {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

export async function insertSubscription(
  tx: Transaction,
  secretKey: SecretKey,
  {
    ownerId,
    ownerKind,
    url,
    description,
    filter,
    customHeaders,
  }: Pick<
    SubscriptionRow,
    "ownerId" | "ownerKind" | "url" | "description" | "filter"
  > & { customHeaders: readonly WebhookCustomHeaderInput[] },
): Promise<WebhookWithSecret> {
  const secret = newSecret();
  const row = one(
    await tx
      .insert(webhookSubscription)
      .values({
        ownerId,
        ownerKind,
        url,
        description,
        filter,
        customHeaders: sealCustomHeaders(secretKey, url, customHeaders),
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

function ownedBy(caller: Caller) {
  return canManageWorkspace(caller)
    ? undefined
    : eq(webhookSubscription.ownerId, caller.actor.id);
}

async function findOwned(db: Queryable, caller: Caller, id: string) {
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
    const auth = authorize(c, "webhooks:manage");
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
    const auth = authorize(c, "webhooks:manage");
    if ("denied" in auth) return auth.denied;
    const request = c.req.valid("json");
    if (!(await urlAllowed(egressAllow, request.url))) {
      return problem(c, "egress-blocked");
    }
    const { actor } = auth.caller;
    const created = await db.transaction((tx) =>
      insertSubscription(tx, secretKey, {
        ...request,
        ownerId: actor.id,
        ownerKind: actor.kind,
      }),
    );
    return c.json(created, 201);
  });

  app.openapi(getWebhookRoute, async (c) => {
    const auth = authorize(c, "webhooks:manage");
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
    const auth = authorize(c, "webhooks:manage");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    if (change.url && !(await urlAllowed(egressAllow, change.url))) {
      return problem(c, "egress-blocked");
    }
    const owned = and(eq(webhookSubscription.id, id), ownedBy(auth.caller));
    const row = await db.transaction(async (tx) => {
      const [stored] = await tx
        .select()
        .from(webhookSubscription)
        .where(owned)
        .for("update");
      if (!stored || Object.keys(change).length === 0) return stored;
      return one(
        await tx
          .update(webhookSubscription)
          .set({
            url: change.url,
            description: change.description,
            filter: change.filter,
            disabledReason: change.disabledReason,
            customHeaders: customHeadersAfter(secretKey, stored, change),
          })
          .where(owned)
          .returning(),
      );
    });
    if (!row) return problem(c, "not-found");
    return c.json(toSubscription(row), 200);
  });

  app.openapi(deleteWebhookRoute, async (c) => {
    const auth = authorize(c, "webhooks:manage");
    if ("denied" in auth) return auth.denied;
    const deleted = await db
      .delete(webhookSubscription)
      .where(
        and(
          eq(webhookSubscription.id, c.req.valid("param").id),
          ownedBy(auth.caller),
        ),
      )
      .returning({ id: webhookSubscription.id });
    if (deleted.length === 0) return problem(c, "not-found");
    return c.body(null, 204);
  });

  app.openapi(rotateWebhookSecretRoute, async (c) => {
    const auth = authorize(c, "webhooks:manage");
    if ("denied" in auth) return auth.denied;
    const secret = newSecret();
    const [row] = await db
      .update(webhookSubscription)
      .set({
        signingSecret: seal(secretKey, secret),
        previousSecret: sql`${webhookSubscription.signingSecret}`,
        secretRotatedAt: sql`now()`,
      })
      .where(
        and(
          eq(webhookSubscription.id, c.req.valid("param").id),
          ownedBy(auth.caller),
        ),
      )
      .returning();
    if (!row) return problem(c, "not-found");
    return c.json({ ...toSubscription(row), secret }, 200);
  });

  app.openapi(listDeliveriesRoute, async (c) => {
    const auth = authorize(c, "webhooks:manage");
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
    const auth = authorize(c, "webhooks:manage");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const { fromSeq, toSeq } = c.req.valid("json");
    const subscription = await findOwned(db, auth.caller, id);
    if (!subscription) return problem(c, "not-found");
    const [oldest] = await db.select({ seq: min(event.seq) }).from(event);
    if (oldest?.seq == null || fromSeq < oldest.seq) {
      return problem(c, "events-pruned", { oldestSeq: oldest?.seq ?? null });
    }
    const matchable = {
      id,
      filter: subscription.filter,
      owner: await viewerOf(db, subscription.ownerId),
    };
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
      await db.transaction(async (tx) => {
        await tx
          .select({ id: webhookSubscription.id })
          .from(webhookSubscription)
          .where(eq(webhookSubscription.id, id))
          .for("key share");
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
      });
      queued += matching.length;
    }
    if (queued > 0) await notifyEvents(db);
    return c.json({ queued }, 202);
  });

  app.openapi(pingWebhookRoute, async (c) => {
    const auth = authorize(c, "webhooks:manage");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const { result, seqs } = await transactWithEvents(db, async (tx) => {
      const subscription = await findOwned(tx, auth.caller, id);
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
