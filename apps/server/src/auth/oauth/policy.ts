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
import type { Access } from "./access.ts";
import { liveGrant } from "./grant-access.ts";
import { isRegisteredRedirectUri } from "./redirect-uri.ts";

export type StoredPolicy = WorkspaceSettings["oauthClientPolicy"];
type RegistrationConfig = {
  oauthClientRegistration: boolean;
  oauthSignIn: boolean;
};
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

type MaximumClient = PolicyClient & { id: string; maximumAccess: Access };
type MaximumApproval = Approval & { clientId: string; maximumAccess: Access };

export function clientMaximum(
  client: MaximumClient,
  approval: MaximumApproval | null,
): Access {
  if (client.registration === "admin") return client.maximumAccess;
  if (
    client.registration === "document" &&
    approval?.disabledAt === null &&
    approval.clientId === client.id
  ) {
    return approval.maximumAccess;
  }
  return "full";
}

export async function readApproval(
  db: Queryable,
  clientId: string,
  { lock }: WorkspaceLock = {},
) {
  const query = db
    .select({
      id: oauthClientApproval.id,
      clientId: oauthClientApproval.clientId,
      maximumAccess: oauthClientApproval.maximumAccess,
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

export async function allowedClientMaximum(
  tx: Queryable,
  client: MaximumClient,
  redirectUri: string | null,
  policy: StoredPolicy,
): Promise<Access | null> {
  const approval =
    client.registration === "document"
      ? await readApproval(tx, client.id, { lock: "share" })
      : null;
  return clientAllowed(client, redirectUri, policy, approval)
    ? clientMaximum(client, approval)
    : null;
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

export function registrationOpen(
  config: RegistrationConfig,
  policy: StoredPolicy | undefined,
): boolean {
  return (
    config.oauthSignIn && config.oauthClientRegistration && policy === "any"
  );
}

export async function describeOAuthClientPolicy(
  db: Queryable,
  policy: StoredPolicy,
  config: RegistrationConfig,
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
    registeredClientsOnly: policy === "registeredOnly",
    dynamicRegistration: {
      configured: config.oauthClientRegistration,
      accepting: registrationOpen(config, policy),
      acceptsWhenAnyClient: registrationOpen(config, "any"),
    },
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
  config: RegistrationConfig,
  by: OAuthAdmin,
): Promise<OAuthClientPolicy | "oauth-registration-changed"> {
  const current = await readOAuthClientPolicy(tx, { lock: "update" });
  const dynamicRegistrationResumes = registrationOpen(config, "any");
  if (
    !change.registeredClientsOnly &&
    change.dynamicRegistrationResumes !== dynamicRegistrationResumes
  ) {
    return "oauth-registration-changed";
  }
  const next = change.registeredClientsOnly ? "registeredOnly" : "any";
  if (current !== next) {
    await updateWorkspaceSettings(tx, { oauthClientPolicy: next });
    await audit(tx, {
      action: "oauthClientPolicyChange",
      outcome: "success",
      actorId: by.userId,
      userId: by.userId,
      client: by.client,
      detail: {
        registeredClientsOnly: {
          from: current === "registeredOnly",
          to: change.registeredClientsOnly,
        },
        ...(!change.registeredClientsOnly && {
          dynamicRegistrationResumes,
        }),
      },
    });
  }
  return describeOAuthClientPolicy(tx, next, config);
}
