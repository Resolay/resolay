import type {
  OAuthClientPolicy,
  UpdateOAuthClientPolicy,
} from "@resolay/schema";
import { and, count, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { Queryable, Transaction } from "../../db/client.ts";
import {
  type OAuthClientSource,
  oauthClient,
  oauthClientApproval,
  oauthGrant,
} from "../../db/schema.ts";
import {
  defaultWorkspaceSettings,
  readWorkspace,
  updateWorkspaceSettings,
  type WorkspaceLock,
  type WorkspaceSettings,
} from "../../db/workspace.ts";
import { audit } from "../audit.ts";
import type { ClientInfo } from "../sessions.ts";
import { liveGrant } from "./clients.ts";
import { isRegisteredRedirectUri } from "./redirect-uri.ts";

type StoredPolicy = WorkspaceSettings["oauthClientPolicy"];
type PolicyClient = { registration: OAuthClientSource; disabled: boolean };
type Approval = { disabledAt: Date | null; redirectUris: readonly string[] };

export type OAuthAdmin = { userId: string; client: ClientInfo };

export function clientAllowed(
  client: PolicyClient,
  redirectUri: string | null,
  policy: StoredPolicy,
  approval: Approval | null,
): boolean {
  return (
    !client.disabled &&
    (policy !== "registeredOnly" ||
      client.registration === "admin" ||
      (client.registration === "document" &&
        approval?.disabledAt === null &&
        redirectUri !== null &&
        isRegisteredRedirectUri(approval.redirectUris, redirectUri)))
  );
}

export async function readApproval(
  db: Queryable,
  clientId: string,
  { lock }: WorkspaceLock = {},
) {
  const query = db
    .select({
      id: oauthClientApproval.id,
      name: oauthClientApproval.name,
      redirectUris: oauthClientApproval.redirectUris,
      approvedAt: sql<string>`${oauthClientApproval.approvedAt}::text`,
      disabledAt: oauthClientApproval.disabledAt,
      disabledVersion: sql<
        string | null
      >`${oauthClientApproval.disabledAt}::text`,
    })
    .from(oauthClientApproval)
    .where(eq(oauthClientApproval.clientId, clientId));
  const [row] = lock ? await query.for(lock) : await query;
  return row ?? null;
}

export async function clientAllowedInTransaction(
  tx: Queryable,
  client: PolicyClient & { id: string },
  redirectUri: string | null,
): Promise<boolean> {
  const policy = await readOAuthClientPolicy(tx, { lock: "share" });
  const approval =
    policy === "registeredOnly" && client.registration === "document"
      ? await readApproval(tx, client.id, { lock: "share" })
      : null;
  return clientAllowed(client, redirectUri, policy, approval);
}

export async function readOAuthClientPolicy(
  db: Queryable,
  lock?: WorkspaceLock,
): Promise<StoredPolicy> {
  return (
    (await readWorkspace(db, lock))?.settings.oauthClientPolicy ??
    defaultWorkspaceSettings.oauthClientPolicy
  );
}

export function nextOAuthClientPolicy(
  current: StoredPolicy,
  change: UpdateOAuthClientPolicy,
): StoredPolicy | "registered-clients-only" {
  const registeredOnly =
    change.registeredClientsOnly ?? current === "registeredOnly";
  const registration =
    change.dynamicRegistration ??
    (!registeredOnly && current === "anyWithRegistration");
  if (registeredOnly)
    return registration ? "registered-clients-only" : "registeredOnly";
  return registration ? "anyWithRegistration" : "any";
}

function policySwitches(policy: StoredPolicy) {
  return {
    dynamicRegistration: policy === "anyWithRegistration",
    registeredClientsOnly: policy === "registeredOnly",
  };
}

export async function describeOAuthClientPolicy(
  db: Queryable,
  policy: StoredPolicy,
): Promise<OAuthClientPolicy> {
  const candidates = await db
    .select({
      userId: oauthGrant.userId,
      redirectUri: oauthGrant.redirectUri,
      client: {
        registration: oauthClient.registration,
        disabled: sql<boolean>`${oauthClient.disabledAt} IS NOT NULL`,
      },
      approval: {
        id: oauthClientApproval.id,
        disabledAt: oauthClientApproval.disabledAt,
        redirectUris: oauthClientApproval.redirectUris,
      },
    })
    .from(oauthGrant)
    .innerJoin(oauthClient, eq(oauthClient.id, oauthGrant.clientId))
    .leftJoin(
      oauthClientApproval,
      eq(oauthClientApproval.clientId, oauthClient.id),
    )
    .where(
      and(
        liveGrant,
        or(
          ne(oauthClient.registration, "admin"),
          isNotNull(oauthClient.disabledAt),
        ),
      ),
    );
  const [clients] = await db
    .select({ total: count() })
    .from(oauthClient)
    .where(
      and(
        eq(oauthClient.registration, "admin"),
        isNull(oauthClient.disabledAt),
      ),
    );
  const [documents] = await db
    .select({ total: count() })
    .from(oauthClientApproval)
    .where(isNull(oauthClientApproval.disabledAt));
  const refused = candidates.filter(
    ({ client, redirectUri, approval }) =>
      !clientAllowed(client, redirectUri, "registeredOnly", approval),
  );
  return {
    ...policySwitches(policy),
    refusedInMode: {
      grants: refused.length,
      people: new Set(refused.map(({ userId }) => userId)).size,
    },
    allowList: {
      registeredClients: clients?.total ?? 0,
      approvedDocuments: documents?.total ?? 0,
    },
  };
}

export async function applyOAuthClientPolicy(
  tx: Transaction,
  change: UpdateOAuthClientPolicy,
  by: OAuthAdmin,
): Promise<OAuthClientPolicy | "registered-clients-only"> {
  const current = await readOAuthClientPolicy(tx, { lock: "update" });
  const next = nextOAuthClientPolicy(current, change);
  if (next === "registered-clients-only") return next;
  if (current !== next) {
    const from = policySwitches(current);
    const to = policySwitches(next);
    await updateWorkspaceSettings(tx, { oauthClientPolicy: next });
    await audit(tx, {
      action: "oauthClientPolicyChange",
      outcome: "success",
      actorId: by.userId,
      userId: by.userId,
      client: by.client,
      detail: {
        dynamicRegistration: {
          from: from.dynamicRegistration,
          to: to.dynamicRegistration,
        },
        registeredClientsOnly: {
          from: from.registeredClientsOnly,
          to: to.registeredClientsOnly,
        },
      },
    });
  }
  return describeOAuthClientPolicy(tx, next);
}
