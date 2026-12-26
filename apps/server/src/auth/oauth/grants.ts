import { type Agent, accessOf, type McpEndpoint } from "@resolay/schema";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  lt,
  lte,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { findAgent, managesCredentials } from "../../db/agents.ts";
import {
  type Database,
  one,
  type Queryable,
  type Transaction,
} from "../../db/client.ts";
import { lockActor, lockUserAccount } from "../../db/locks.ts";
import {
  actor,
  apiToken,
  appUser,
  oauthClient,
  oauthClientApproval,
  oauthCode,
  oauthGrant,
  oauthRefreshToken,
} from "../../db/schema.ts";
import { audit } from "../audit.ts";
import { randomBase62, sha256 } from "../secrets.ts";
import { type ClientInfo, holdSessionOf } from "../sessions.ts";
import {
  freshToken,
  newRefreshToken,
  type RefreshToken,
  type TokenSecret,
} from "../tokens.ts";
import {
  type Access,
  capAccess,
  grantScopesOf,
  tokenScopesOf,
} from "./access.ts";
import {
  consentLifetimeMinutes,
  type PendingAuthorization,
} from "./authorization.ts";
import { clientListsRedirect, clientSummaryOf, findClient } from "./clients.ts";
import {
  type GrantEnding,
  grantAuditDetail,
  liveGrant,
  lockClientGrantCreation,
  narrowGrants,
  recordGrantEnd,
} from "./grant-access.ts";
import {
  clientAllowed,
  clientMaximum,
  readApproval,
  readOAuthClientPolicy,
} from "./policy.ts";
import {
  type PresentedRefresh,
  type RefreshTransition,
  refreshTokenLifetimeDays,
} from "./refresh.ts";

const codeLifetimeMinutes = 10;
export const accessTokenLifetimeSeconds = 24 * 60 * 60;

export type Grant = {
  id: string;
  userId: string;
  agentId: string | null;
  clientId: string;
  endpoint: McpEndpoint;
  redirectUri: string | null;
  access: Access;
};

export type LockedGrant = Grant & { readonly __brand: "LockedGrant" };

type HeldGrant = { grant: LockedGrant; personActive: boolean };

export type IssuedPair = {
  accessToken: TokenSecret;
  refreshToken: RefreshToken;
};

type SpentCode = HeldGrant & {
  redirectUri: string;
  codeChallenge: string;
  live: boolean;
};

export type LockedRefresh = {
  hash: Buffer;
  grant: LockedGrant;
  presented: PresentedRefresh;
  at: Date;
};

const grantFields = {
  id: oauthGrant.id,
  userId: oauthGrant.userId,
  agentId: oauthGrant.agentId,
  clientId: oauthGrant.clientId,
  endpoint: oauthGrant.resource,
  redirectUri: oauthGrant.redirectUri,
  scopes: oauthGrant.scopes,
};

function grantOf({
  scopes,
  ...held
}: Omit<Grant, "access"> & {
  scopes: typeof oauthGrant.$inferSelect.scopes;
}): Grant {
  return { ...held, access: accessOf(scopes) };
}

export async function lockGrant(
  tx: Transaction,
  grantId: string,
  holder?: SQL,
): Promise<HeldGrant | null> {
  const [row] = await tx
    .select({
      ...grantFields,
      personActive: sql<boolean>`${actor.deactivatedAt} IS NULL`,
    })
    .from(oauthGrant)
    .innerJoin(actor, eq(actor.id, oauthGrant.userId))
    .where(and(eq(oauthGrant.id, grantId), holder))
    .for("update", { of: oauthGrant });
  if (!row) return null;
  const { personActive, ...grant } = row;
  return { grant: grantOf(grant) as LockedGrant, personActive };
}

async function lockAgentForApproval(
  tx: Transaction,
  approverId: string,
  agentId: string,
): Promise<Agent | "agent-in-private-team" | null> {
  const [approver] = await tx
    .select({ role: appUser.role })
    .from(appUser)
    .where(eq(appUser.actorId, approverId));
  if (approver?.role !== "admin") return null;
  await lockActor(tx, agentId, "change");
  const agent = await findAgent(tx, agentId);
  if (agent?.deactivatedAt !== null) return null;
  const reader = { account: approverId };
  return (await managesCredentials(tx, reader, agentId, "lock"))
    ? agent
    : "agent-in-private-team";
}

type Issuance =
  | { outcome: "issued"; code: string }
  | { outcome: "signed-out" | "agent-not-available" | "client-not-allowed" }
  | { outcome: "agent-in-private-team" };

export async function issueCode(
  tx: Transaction,
  pending: PendingAuthorization,
  { access, agentId }: Pick<Grant, "access" | "agentId">,
  from: ClientInfo,
): Promise<Issuance> {
  const policy = await readOAuthClientPolicy(tx, { lock: "share" });
  await lockUserAccount(tx, pending.userId, "share");
  if ((await holdSessionOf(tx, pending.sessionHash, pending.userId)) === null) {
    return { outcome: "signed-out" };
  }
  const agent =
    agentId === null
      ? null
      : await lockAgentForApproval(tx, pending.userId, agentId);
  if (typeof agent === "string") return { outcome: agent };
  if (agentId !== null && agent === null) {
    return { outcome: "agent-not-available" };
  }
  await lockClientGrantCreation(tx, pending.clientId);
  const client = await findClient(tx, pending.clientId, "share");
  const approval =
    client?.registration === "document"
      ? await readApproval(tx, client.id, { lock: "share" })
      : null;
  if (
    !client ||
    !clientListsRedirect(client, pending.redirectUri) ||
    !clientAllowed(client, pending.redirectUri, policy, approval)
  ) {
    return { outcome: "client-not-allowed" };
  }
  const effectiveAccess = capAccess(access, clientMaximum(client, approval));
  const code = await grantWithCode(tx, pending, agent, effectiveAccess, from);
  return { outcome: "issued", code };
}

async function grantWithCode(
  tx: Transaction,
  pending: PendingAuthorization,
  agent: Agent | null,
  access: Access,
  from: ClientInfo,
): Promise<string> {
  const grant = one(
    await tx
      .insert(oauthGrant)
      .values({
        userId: pending.userId,
        agentId: agent?.id ?? null,
        clientId: pending.clientId,
        resource: pending.endpoint,
        redirectUri: pending.redirectUri,
        scopes: grantScopesOf[access],
      })
      .returning(),
  );
  const code = randomBase62();
  await tx.insert(oauthCode).values({
    codeHash: sha256(code),
    grantId: grant.id,
    redirectUri: pending.redirectUri,
    codeChallenge: pending.codeChallenge,
    expiresAt: sql`now() + make_interval(mins => ${codeLifetimeMinutes})`,
  });
  await tx
    .update(oauthClient)
    .set({ lastGrantedAt: sql`now()` })
    .where(
      and(
        eq(oauthClient.id, pending.clientId),
        eq(oauthClient.registration, "dynamic"),
      ),
    );
  await audit(tx, {
    action: "oauthAuthorize",
    outcome: "success",
    actorId: pending.userId,
    userId: agent?.id ?? pending.userId,
    client: from,
    detail: grantAuditDetail(grant, agent?.handle),
  });
  return code;
}

export async function lockCodeGrant(
  tx: Transaction,
  code: string,
): Promise<HeldGrant | null> {
  const [found] = await tx
    .select({ grantId: oauthCode.grantId })
    .from(oauthCode)
    .where(eq(oauthCode.codeHash, sha256(code)));
  return found ? lockGrant(tx, found.grantId) : null;
}

export async function spendCode(
  tx: Transaction,
  code: string,
  held?: HeldGrant | null,
): Promise<SpentCode | null> {
  held = held === undefined ? await lockCodeGrant(tx, code) : held;
  if (!held) return null;
  const codeHash = sha256(code);
  const [spent] = await tx
    .delete(oauthCode)
    .where(eq(oauthCode.codeHash, codeHash))
    .returning({
      redirectUri: oauthCode.redirectUri,
      codeChallenge: oauthCode.codeChallenge,
      live: sql<boolean>`${oauthCode.expiresAt} > now()`,
    });
  return spent ? { ...held, ...spent } : null;
}

export async function issuePair(
  tx: Transaction,
  grant: LockedGrant,
  access: Access,
): Promise<IssuedPair & { refreshHash: Buffer }> {
  const issued = freshToken("access");
  const token = one(
    await tx
      .insert(apiToken)
      .values({
        ...issued.stored,
        kind: grant.agentId ? "agent" : "human",
        actorId: grant.agentId ?? grant.userId,
        grantId: grant.id,
        scopes: tokenScopesOf[access],
        expiresAt: sql`now() + make_interval(secs => ${accessTokenLifetimeSeconds})`,
      })
      .returning({ id: apiToken.id }),
  );
  const refresh = newRefreshToken();
  await tx.insert(oauthRefreshToken).values({
    hash: refresh.hash,
    grantId: grant.id,
    accessTokenId: token.id,
    expiresAt: sql`now() + make_interval(days => ${refreshTokenLifetimeDays})`,
  });
  return {
    accessToken: issued.secret,
    refreshToken: refresh.secret,
    refreshHash: refresh.hash,
  };
}

export async function lockRefresh(
  tx: Transaction,
  secret: string,
): Promise<LockedRefresh | null> {
  const hash = sha256(secret);
  const [found] = await tx
    .select({ grantId: oauthRefreshToken.grantId })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.hash, hash));
  const held = found && (await lockGrant(tx, found.grantId));
  if (!held) return null;
  const [row] = await tx
    .select({
      expiresAt: oauthRefreshToken.expiresAt,
      usedAt: oauthRefreshToken.usedAt,
      replacedBy: oauthRefreshToken.replacedBy,
      at: sql`now()`.mapWith(oauthRefreshToken.expiresAt),
    })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.hash, hash))
    .for("update");
  if (!row) return null;
  const [successor] = row.replacedBy
    ? await tx
        .select({
          hash: oauthRefreshToken.hash,
          usedAt: oauthRefreshToken.usedAt,
        })
        .from(oauthRefreshToken)
        .where(eq(oauthRefreshToken.hash, row.replacedBy))
        .for("update")
    : [];
  return {
    hash,
    grant: held.grant,
    at: row.at,
    presented: {
      clientId: held.grant.clientId,
      expiresAt: row.expiresAt,
      usedAt: row.usedAt,
      personActive: held.personActive,
      successor: successor ?? null,
    },
  };
}

export async function applyRefresh(
  tx: Transaction,
  locked: LockedRefresh,
  transition: Extract<
    RefreshTransition,
    { kind: "rotate" | "replace-successor" }
  >,
  access: Access,
): Promise<IssuedPair> {
  if (transition.kind === "replace-successor") {
    const [replaced] = await tx
      .delete(oauthRefreshToken)
      .where(eq(oauthRefreshToken.hash, transition.successor))
      .returning({ accessTokenId: oauthRefreshToken.accessTokenId });
    if (replaced?.accessTokenId) {
      await tx.delete(apiToken).where(eq(apiToken.id, replaced.accessTokenId));
    }
  }
  if (access === "read" && locked.grant.access === "full") {
    await narrowGrants(tx, eq(oauthGrant.id, locked.grant.id));
  }
  const { refreshHash, ...pair } = await issuePair(tx, locked.grant, access);
  await tx
    .update(oauthRefreshToken)
    .set({
      usedAt: sql`coalesce(${oauthRefreshToken.usedAt}, now())`,
      replacedBy: refreshHash,
    })
    .where(eq(oauthRefreshToken.hash, locked.hash));
  return pair;
}

export async function liveGrants(
  db: Queryable,
  condition: SQL | undefined,
  limit?: number,
) {
  const policy = await readOAuthClientPolicy(db);
  const query = db
    .select({
      id: oauthGrant.id,
      approvedBy: oauthGrant.userId,
      actingAs: {
        id: actor.id,
        handle: actor.handle,
        displayName: actor.displayName,
      },
      redirectUri: oauthGrant.redirectUri,
      approval: {
        id: oauthClientApproval.id,
        disabledAt: oauthClientApproval.disabledAt,
        redirectUris: oauthClientApproval.redirectUris,
      },
      client: {
        id: oauthClient.id,
        name: oauthClient.name,
        registration: oauthClient.registration,
        disabled: sql<boolean>`${oauthClient.disabledAt} IS NOT NULL`,
      },
      resource: oauthGrant.resource,
      scopes: oauthGrant.scopes,
      createdAt: oauthGrant.createdAt,
      lastUsedAt: oauthGrant.lastUsedAt,
    })
    .from(oauthGrant)
    .innerJoin(oauthClient, eq(oauthClient.id, oauthGrant.clientId))
    .leftJoin(actor, eq(actor.id, oauthGrant.agentId))
    .leftJoin(
      oauthClientApproval,
      eq(oauthClientApproval.clientId, oauthClient.id),
    )
    .where(and(condition, liveGrant))
    .orderBy(desc(oauthGrant.id));
  const rows = await (limit === undefined ? query : query.limit(limit));
  return rows.map((row) => ({
    ...row,
    client: clientSummaryOf(row.client),
    clientAllowed: clientAllowed(
      row.client,
      row.redirectUri,
      policy,
      row.approval,
    ),
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  }));
}

export function revokeGrant(
  db: Database,
  id: string,
  holder: SQL,
  ending: GrantEnding,
  holdAdmin?: (tx: Transaction) => Promise<unknown>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await holdAdmin?.(tx);
    const held = await lockGrant(tx, id, holder);
    const [live] = await tx
      .select({ id: oauthGrant.id })
      .from(oauthGrant)
      .where(and(eq(oauthGrant.id, id), liveGrant));
    if (!held || !live) return false;
    await endGrant(tx, held.grant, ending);
    return true;
  });
}

export async function lockGrantOfToken(
  tx: Transaction,
  token: string,
): Promise<LockedGrant | null> {
  const hash = sha256(token);
  const [found] = await tx
    .select({ grantId: oauthRefreshToken.grantId })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.hash, hash))
    .unionAll(
      tx
        .select({ grantId: sql<string>`${apiToken.grantId}` })
        .from(apiToken)
        .where(and(eq(apiToken.hash, hash), isNotNull(apiToken.grantId))),
    );
  const held = found && (await lockGrant(tx, found.grantId));
  return held ? held.grant : null;
}

const unusedRegisteredClientDays = 30;

function unheldGrantsWhere(db: Queryable, condition: SQL) {
  return db
    .select({ id: oauthGrant.id })
    .from(oauthGrant)
    .where(condition)
    .for("update", { skipLocked: true });
}

export async function pruneOAuthSignIn(db: Queryable): Promise<void> {
  const expired = lte(oauthRefreshToken.expiresAt, sql`now()`);
  await db
    .delete(oauthRefreshToken)
    .where(
      and(
        expired,
        inArray(
          oauthRefreshToken.grantId,
          unheldGrantsWhere(
            db,
            sql`EXISTS (SELECT 1 FROM ${oauthRefreshToken} WHERE ${oauthRefreshToken.grantId} = ${oauthGrant.id} AND ${expired})`,
          ),
        ),
      ),
    );
  await db
    .delete(oauthGrant)
    .where(inArray(oauthGrant.id, unheldGrantsWhere(db, not(liveGrant))));
  await db
    .delete(oauthClient)
    .where(
      and(
        sql`NOT EXISTS (SELECT 1 FROM ${oauthGrant} WHERE ${oauthGrant.clientId} = ${oauthClient.id})`,
        or(
          and(
            eq(oauthClient.registration, "dynamic"),
            lt(
              sql`coalesce(${oauthClient.lastGrantedAt}, ${oauthClient.createdAt})`,
              sql`now() - make_interval(days => ${unusedRegisteredClientDays})`,
            ),
          ),
          and(
            eq(oauthClient.registration, "document"),
            lt(
              oauthClient.metadataExpiresAt,
              sql`now() - make_interval(mins => ${consentLifetimeMinutes})`,
            ),
          ),
        ),
      ),
    );
}

export async function endGrant(
  tx: Transaction,
  grant: LockedGrant,
  ending: GrantEnding,
): Promise<void> {
  await tx.delete(oauthGrant).where(eq(oauthGrant.id, grant.id));
  await recordGrantEnd(
    tx,
    { ...grant, scopes: grantScopesOf[grant.access] },
    ending,
  );
}
