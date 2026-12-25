import {
  and,
  arrayContained,
  asc,
  count,
  countDistinct,
  eq,
  getTableColumns,
  isNotNull,
  not,
  type SQL,
  sql,
} from "drizzle-orm";
import { one, type Queryable, type Transaction } from "../../db/client.ts";
import {
  actor,
  apiToken,
  type oauthClient,
  type oauthClientApproval,
  oauthCode,
  oauthGrant,
  oauthRefreshToken,
} from "../../db/schema.ts";
import { lockWindowKey } from "../../db/sliding-window.ts";
import { audit } from "../audit.ts";
import type { ClientInfo } from "../sessions.ts";
import { type Access, grantScopesOf, tokenScopesOf } from "./access.ts";
import type { OAuthAdmin } from "./policy.ts";

export const liveGrant = sql`(EXISTS (SELECT 1 FROM ${oauthCode} WHERE ${oauthCode.grantId} = ${oauthGrant.id} AND ${oauthCode.expiresAt} > now())
  OR EXISTS (SELECT 1 FROM ${oauthRefreshToken} WHERE ${oauthRefreshToken.grantId} = ${oauthGrant.id} AND ${oauthRefreshToken.expiresAt} > now()))`;

const writableGrant = sql`${oauthGrant.scopes} = '{read,write}'`;

export function liveConnections(
  db: Queryable,
  clientId:
    | string
    | typeof oauthClient.id
    | typeof oauthClientApproval.clientId,
  only?: SQL,
) {
  return db
    .select({
      grants: count().as("grants"),
      people: countDistinct(oauthGrant.userId).as("people"),
      writableGrants: sql<number>`count(*) FILTER (WHERE ${writableGrant})`
        .mapWith(Number)
        .as("writable_grants"),
      writablePeople:
        sql<number>`count(DISTINCT ${oauthGrant.userId}) FILTER (WHERE ${writableGrant})`
          .mapWith(Number)
          .as("writable_people"),
    })
    .from(oauthGrant)
    .where(and(eq(oauthGrant.clientId, clientId), liveGrant, only));
}

export function describeConnections({
  grants,
  people,
  writableGrants,
  writablePeople,
}: Awaited<ReturnType<typeof liveConnections>>[number]) {
  return {
    grants,
    people,
    writable: { grants: writableGrants, people: writablePeople },
  };
}

export type GrantEnding = {
  by: string | null;
  from?: ClientInfo;
  reason?:
    | "refresh-reuse"
    | "agent-deactivated"
    | "approver-deactivated"
    | "approver-lost-admin"
    | "password-reset";
};

type AuditedGrant = Pick<
  typeof oauthGrant.$inferSelect,
  "id" | "userId" | "agentId" | "clientId" | "scopes"
>;

export function grantAuditDetail(
  grant: AuditedGrant,
  agentHandle: string | undefined,
) {
  return {
    ...(grant.agentId && {
      grantId: grant.id,
      approvedBy: grant.userId,
      agentId: grant.agentId,
      agentHandle,
    }),
    clientId: grant.clientId,
    scopes: grant.scopes,
  };
}

export async function recordGrantEnd(
  tx: Transaction,
  grant: AuditedGrant,
  { by, from, reason }: GrantEnding,
): Promise<void> {
  const [agent] = grant.agentId
    ? await tx
        .select({ handle: actor.handle })
        .from(actor)
        .where(eq(actor.id, grant.agentId))
    : [];
  await audit(tx, {
    action: "oauthRevoke",
    outcome: "success",
    actorId: grant.agentId ? by : grant.userId,
    userId: grant.agentId ?? grant.userId,
    ...(from && { client: from }),
    detail: {
      ...grantAuditDetail(grant, agent?.handle),
      ...(reason && { reason }),
    },
  });
}

export async function endAgentGrants(
  tx: Transaction,
  condition: SQL,
  ending: GrantEnding,
): Promise<void> {
  const held = await tx
    .select({ id: oauthGrant.id })
    .from(oauthGrant)
    .where(and(condition, isNotNull(oauthGrant.agentId)))
    .orderBy(asc(oauthGrant.id))
    .for("update");
  for (const { id } of held) {
    const { live, ...grant } = one(
      await tx
        .delete(oauthGrant)
        .where(eq(oauthGrant.id, id))
        .returning({
          ...getTableColumns(oauthGrant),
          live: sql<boolean>`${liveGrant}`,
        }),
    );
    if (live) await recordGrantEnd(tx, grant, ending);
  }
}

export function lockClientGrantCreation(
  tx: Transaction,
  id: string,
): Promise<void> {
  return lockWindowKey(tx, `oauth-client-grant-creation:${id}`);
}

export async function holdClientGrants(tx: Transaction, clientId: string) {
  await lockClientGrantCreation(tx, clientId);
  return tx
    .select({ id: oauthGrant.id, redirectUri: oauthGrant.redirectUri })
    .from(oauthGrant)
    .where(eq(oauthGrant.clientId, clientId))
    .orderBy(asc(oauthGrant.id))
    .for("update");
}

export async function narrowGrants(tx: Transaction, condition: SQL) {
  const narrowed = await tx
    .update(oauthGrant)
    .set({ scopes: grantScopesOf.read })
    .where(and(condition, writableGrant))
    .returning({
      id: oauthGrant.id,
      userId: oauthGrant.userId,
      live: sql<boolean>`${liveGrant}`,
    });
  if (narrowed.length > 0) {
    const ids = sql.param(narrowed.map(({ id }) => id));
    await tx
      .delete(apiToken)
      .where(
        and(
          sql`${apiToken.grantId} = ANY(${ids}::uuid[])`,
          not(arrayContained(apiToken.scopes, tokenScopesOf.read)),
        ),
      );
  }
  const live = narrowed.filter((grant) => grant.live);
  return {
    grantsNarrowed: live.length,
    people: new Set(live.map(({ userId }) => userId)).size,
  };
}

export async function applyMaximumAccessChange(
  tx: Transaction,
  target: { clientId: string; name: string } & (
    | { approvalId: null }
    | { approvalId: string; disabled: boolean }
  ),
  from: Access,
  to: Access,
  by: OAuthAdmin,
) {
  const { clientId, name, approvalId } = target;
  const narrowed =
    to === "read" && (approvalId === null || !target.disabled)
      ? await narrowGrants(tx, eq(oauthGrant.clientId, clientId))
      : { grantsNarrowed: 0, people: 0 };
  await audit(tx, {
    action: "oauthClientAccessChange",
    outcome: "success",
    actorId: by.userId,
    userId: by.userId,
    client: by.client,
    detail: {
      clientId,
      name,
      approvalId,
      maximumAccess: { from, to },
      ...narrowed,
    },
  });
}
