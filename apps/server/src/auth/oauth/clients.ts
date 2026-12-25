import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import {
  type AdminOAuthClient,
  type CreatedAdminOAuthClient,
  clientIdPattern,
  mcpClientGrantTypes,
  OAuthClientRegistration,
  type OAuthClientSummary,
  type OAuthRegisteredClient,
  type RegisterAdminOAuthClient,
  type RotatedOAuthClientSecret,
} from "@resolay/schema";
import { and, desc, eq, max, sql } from "drizzle-orm";
import { z } from "zod";
import { one, type Queryable, type Transaction } from "../../db/client.ts";
import { toActorSummary } from "../../db/projects.ts";
import {
  actor,
  type OAuthClientSource,
  oauthClient,
  oauthGrant,
} from "../../db/schema.ts";
import { checkedRequest } from "../../events/checked-request.ts";
import type { EgressAllowList } from "../../events/egress.ts";
import { audit } from "../audit.ts";
import { sameHash, sha256 } from "../secrets.ts";
import { newClientSecret } from "../tokens.ts";
import type { Access } from "./access.ts";
import {
  applyMaximumAccessChange,
  describeConnections,
  holdClientGrants,
  liveConnections,
} from "./grant-access.ts";
import type { OAuthAdmin } from "./policy.ts";
import {
  isRegisteredRedirectUri,
  redirectTargetOf,
  redirectUriHasCredentials,
} from "./redirect-uri.ts";

export type ClientRef =
  | { kind: "registered"; id: string }
  | { kind: "document"; url: string };

type SecretMethod = "client_secret_basic" | "client_secret_post";

export type OAuthClient = {
  id: string;
  name: string;
  redirectUris: readonly string[];
  registration: OAuthClientSource;
  maximumAccess: Access;
  disabled: boolean;
} & (
  | { kind: "secret"; method: SecretMethod; secretHash: Buffer }
  | { kind: "public" }
  | { kind: "document"; fresh: boolean }
);

export type ClientPresentation =
  | { clientId: string; via: "basic"; secret: string }
  | { clientId: string; via: "post"; secret: string | null };

const documentFetchLimits = {
  timeoutMs: 5000,
  maxResponseBytes: 64 * 1024,
};

const documentLifetimeAtMostSeconds = 24 * 60 * 60;

const ClientIdDocument = z.object({
  client_id: z.string(),
  client_name: OAuthClientRegistration.shape.client_name,
  redirect_uris: z.array(z.string()).min(1).max(20),
  token_endpoint_auth_method: z.literal("none").optional(),
});

export function clientRefOf(value: string): ClientRef | null {
  if (clientIdPattern.test(value)) return { kind: "registered", id: value };
  if (/[?#]/.test(value) || !URL.canParse(value)) return null;
  const url = new URL(value);
  const document =
    url.protocol === "https:" &&
    url.href === value &&
    url.pathname !== "/" &&
    url.username === "" &&
    url.password === "";
  return document ? { kind: "document", url: value } : null;
}

export function clientSummaryOf({
  id,
  name,
  registration,
}: Pick<OAuthClient, "id" | "name" | "registration">): OAuthClientSummary {
  const host = clientRefOf(id)?.kind === "document" ? new URL(id).host : null;
  return { id, name, host, registeredByAdmin: registration === "admin" };
}

export function authenticates(
  client: OAuthClient,
  presented: ClientPresentation,
): boolean {
  switch (client.kind) {
    case "public":
    case "document":
      return presented.via === "post" && presented.secret === null;
    case "secret": {
      const via = client.method === "client_secret_basic" ? "basic" : "post";
      return (
        presented.via === via &&
        presented.secret !== null &&
        sameHash(sha256(presented.secret), client.secretHash)
      );
    }
  }
}

export function clientListsRedirect(client: OAuthClient, uri: string): boolean {
  return (
    redirectTargetOf(uri) !== null &&
    (client.registration === "admin"
      ? client.redirectUris.includes(uri)
      : isRegisteredRedirectUri(client.redirectUris, uri))
  );
}

export async function findClient(
  db: Queryable,
  id: string,
  lock?: "share",
): Promise<OAuthClient | null> {
  const query = db
    .select({
      id: oauthClient.id,
      name: oauthClient.name,
      redirectUris: oauthClient.redirectUris,
      authMethod: oauthClient.authMethod,
      secretHash: oauthClient.secretHash,
      registration: oauthClient.registration,
      maximumAccess: oauthClient.maximumAccess,
      disabled: sql<boolean>`${oauthClient.disabledAt} IS NOT NULL`,
      fresh: sql<boolean>`coalesce(${oauthClient.metadataExpiresAt} > now(), false)`,
    })
    .from(oauthClient)
    .where(eq(oauthClient.id, id));
  const [row] = lock ? await query.for(lock) : await query;
  if (!row) return null;
  const { authMethod, secretHash, fresh, ...held } = row;
  if (held.registration === "document")
    return { ...held, kind: "document", fresh };
  if (authMethod === "none" || secretHash === null) {
    return { ...held, kind: "public" };
  }
  return {
    ...held,
    kind: "secret",
    method: authMethod,
    secretHash,
  };
}

export async function registerClient(
  db: Queryable,
  registration: OAuthClientRegistration,
): Promise<OAuthRegisteredClient> {
  const method = registration.token_endpoint_auth_method ?? "none";
  const secret = method === "none" ? null : newClientSecret();
  const { id } = one(
    await db
      .insert(oauthClient)
      .values({
        id: randomBytes(16).toString("hex"),
        name: registration.client_name,
        registration: "dynamic",
        redirectUris: registration.redirect_uris,
        authMethod: method,
        secretHash: secret?.hash ?? null,
      })
      .returning({ id: oauthClient.id }),
  );
  return {
    client_id: id,
    ...(secret
      ? { client_secret: secret.secret, client_secret_expires_at: 0 }
      : {}),
    client_name: registration.client_name,
    redirect_uris: registration.redirect_uris,
    grant_types: [...mcpClientGrantTypes],
    response_types: ["code"],
    token_endpoint_auth_method: method,
  };
}

function cacheLifetimeSeconds({
  "cache-control": cacheControl,
  age,
}: IncomingHttpHeaders): number {
  const directives = (cacheControl ?? "")
    .toLowerCase()
    .split(",")
    .map((directive) => directive.trim());
  if (directives.some((d) => d === "no-store" || d === "no-cache")) return 0;
  const maxAge = directives
    .map((directive) => /^max-age=(\d+)$/.exec(directive)?.[1])
    .find((value) => value !== undefined);
  const agedFor = (age ?? "0").trim();
  if (!/^\d+$/.test(agedFor)) return 0;
  return Math.min(
    Math.max(0, Number(maxAge ?? 0) - Number(agedFor)),
    documentLifetimeAtMostSeconds,
  );
}

export async function fetchDocument(
  url: string,
  allow: EgressAllowList,
  { rejectRedirectCredentials = false } = {},
): Promise<
  | { name: string; redirectUris: string[]; lifetime: number }
  | { detail: string }
  | { invalid: string }
> {
  const answer = await checkedRequest(
    new URL(url),
    { method: "GET", headers: { accept: "application/json" }, body: "" },
    allow,
    { ...documentFetchLimits, responseBody: "complete" },
  );
  const failed = (reason: string) => ({
    detail: `The document could not be fetched: ${reason}.`,
  });
  if (answer.kind === "failed") {
    if (answer.error === "egress-blocked")
      return failed("the outbound address rule refused the address");
    if (answer.error === "timeout") return failed("the request timed out");
    return failed("the server did not return a complete response");
  }
  if (answer.status !== 200)
    return failed(`the server returned HTTP ${answer.status}`);
  if (!answer.readToEnd) return failed("the response exceeded 64 KB");
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer.body.toString("utf8"));
  } catch {
    return failed("the response is not JSON");
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    "client_id" in parsed &&
    parsed.client_id !== url
  ) {
    return { detail: "The document's client_id does not equal this URL." };
  }
  const document = ClientIdDocument.safeParse(parsed);
  if (!document.success) {
    if (document.error.issues.some(({ path }) => path[0] === "client_id")) {
      return { detail: "The document's client_id does not equal this URL." };
    }
    return {
      detail:
        "The document does not list client_name and 1 to 20 redirect_uris, or names a token_endpoint_auth_method other than none.",
    };
  }
  if (rejectRedirectCredentials) {
    const index = document.data.redirect_uris.findIndex(
      redirectUriHasCredentials,
    );
    if (index !== -1) {
      return {
        invalid: `The redirect URI at index ${index} must not contain a username or password.`,
      };
    }
  }
  const invalid = document.data.redirect_uris.find(
    (uri) => redirectTargetOf(uri) === null,
  );
  if (invalid !== undefined) {
    const uri = URL.canParse(invalid) ? new URL(invalid) : null;
    const address =
      uri &&
      !uri.username &&
      !uri.password &&
      !uri.search &&
      !uri.hash &&
      uri.host
        ? `: ${uri.origin}${uri.pathname}`
        : "";
    return {
      detail: `The document lists a redirect URI that Resolay does not accept${address}.`,
    };
  }
  return {
    name: document.data.client_name,
    redirectUris: document.data.redirect_uris,
    lifetime: cacheLifetimeSeconds(answer.headers),
  };
}

export async function fetchClientDocument(
  db: Queryable,
  url: string,
  allow: EgressAllowList,
): Promise<OAuthClient | null> {
  const document = await fetchDocument(url, allow);
  if ("detail" in document || "invalid" in document) return null;
  const { name, redirectUris, lifetime } = document;
  const values = {
    name,
    redirectUris,
    fetchedAt: sql`clock_timestamp()`,
    metadataExpiresAt: sql`now() + make_interval(secs => ${lifetime})`,
  };
  await db
    .insert(oauthClient)
    .values({
      id: url,
      authMethod: "none",
      registration: "document",
      ...values,
    })
    .onConflictDoUpdate({ target: oauthClient.id, set: values });
  return {
    id: url,
    name: values.name,
    redirectUris: values.redirectUris,
    kind: "document",
    registration: "document",
    maximumAccess: "full",
    disabled: false,
    fresh: lifetime > 0,
  };
}

const adminClient = eq(oauthClient.registration, "admin");

function adminClientsQuery(db: Queryable) {
  const connections = liveConnections(db, oauthClient.id).as("connections");
  const lastUsedAt = db
    .select({ at: max(oauthGrant.lastUsedAt) })
    .from(oauthGrant)
    .where(eq(oauthGrant.clientId, oauthClient.id));
  return db
    .select({
      id: oauthClient.id,
      name: oauthClient.name,
      redirectUris: oauthClient.redirectUris,
      tokenEndpointAuthMethod: oauthClient.authMethod,
      maximumAccess: oauthClient.maximumAccess,
      disabled: sql<boolean>`${oauthClient.disabledAt} IS NOT NULL`,
      createdAt: oauthClient.createdAt,
      createdBy: {
        id: actor.id,
        kind: actor.kind,
        handle: actor.handle,
        displayName: actor.displayName,
        ownerId: sql<null>`NULL`,
        deactivatedAt: actor.deactivatedAt,
      },
      connections: {
        grants: connections.grants,
        people: connections.people,
        writableGrants: connections.writableGrants,
        writablePeople: connections.writablePeople,
      },
      lastUsedAt: sql`(${lastUsedAt})`.mapWith(oauthGrant.lastUsedAt),
    })
    .from(oauthClient)
    .innerJoin(actor, eq(actor.id, oauthClient.createdBy))
    .crossJoinLateral(connections);
}

type AdminClientRow = Awaited<ReturnType<typeof adminClientsQuery>>[number];

function toAdminOAuthClient(row: AdminClientRow): AdminOAuthClient {
  return {
    ...row,
    connections: describeConnections(row.connections),
    createdAt: row.createdAt.toISOString(),
    createdBy: toActorSummary(row.createdBy),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  };
}

export async function findAdminClient(
  db: Queryable,
  id: string,
): Promise<AdminOAuthClient | null> {
  const [found] = await adminClientsQuery(db).where(
    and(adminClient, eq(oauthClient.id, id)),
  );
  return found ? toAdminOAuthClient(found) : null;
}

export async function listAdminClients(
  db: Queryable,
  { after, limit }: { after: string | null; limit: number },
): Promise<AdminOAuthClient[]> {
  const rows = await adminClientsQuery(db)
    .where(
      and(
        adminClient,
        after === null
          ? undefined
          : sql`
      (${oauthClient.createdAt}, ${oauthClient.id}) < (
        SELECT cursor_client.created_at, cursor_client.id FROM oauth_client AS cursor_client
        WHERE cursor_client.id = ${after} AND cursor_client.registration = 'admin'
      )`,
      ),
    )
    .orderBy(desc(oauthClient.createdAt), desc(oauthClient.id))
    .limit(limit + 1);
  return rows.map(toAdminOAuthClient);
}

export async function registerAdminClient(
  tx: Transaction,
  input: RegisterAdminOAuthClient,
  by: OAuthAdmin,
): Promise<CreatedAdminOAuthClient> {
  const {
    name,
    redirectUris,
    tokenEndpointAuthMethod,
    maximumAccess = "full",
  } = input;
  const secret = tokenEndpointAuthMethod === "none" ? null : newClientSecret();
  const { id } = one(
    await tx
      .insert(oauthClient)
      .values({
        id: randomBytes(16).toString("hex"),
        name,
        redirectUris,
        authMethod: tokenEndpointAuthMethod,
        registration: "admin",
        maximumAccess,
        createdBy: by.userId,
        secretHash: secret?.hash ?? null,
      })
      .returning({ id: oauthClient.id }),
  );
  await audit(tx, {
    action: "oauthClientRegister",
    outcome: "success",
    actorId: by.userId,
    userId: by.userId,
    client: by.client,
    detail: {
      clientId: id,
      name,
      redirectUris,
      tokenEndpointAuthMethod,
      maximumAccess,
    },
  });
  const registered = await findAdminClient(tx, id);
  if (!registered) throw new Error("OAuth client registration was not saved");
  return { ...registered, clientSecret: secret?.secret ?? null };
}

function adminClientRow(
  tx: Transaction,
  id: string,
  lock: "update" | "no key update" = "no key update",
) {
  return tx
    .select({
      name: oauthClient.name,
      disabledAt: oauthClient.disabledAt,
      method: oauthClient.authMethod,
      maximumAccess: oauthClient.maximumAccess,
    })
    .from(oauthClient)
    .where(and(adminClient, eq(oauthClient.id, id)))
    .for(lock);
}

export async function disableAdminClient(
  tx: Transaction,
  id: string,
  by: OAuthAdmin,
): Promise<AdminOAuthClient | null> {
  await holdClientGrants(tx, id);
  const [client] = await adminClientRow(tx, id);
  if (!client) return null;
  if (client.disabledAt === null) {
    const { grants, people } = one(await liveConnections(tx, id));
    await tx
      .update(oauthClient)
      .set({ disabledAt: sql`now()` })
      .where(eq(oauthClient.id, id));
    await tx.delete(oauthGrant).where(eq(oauthGrant.clientId, id));
    await audit(tx, {
      action: "oauthClientDisable",
      outcome: "success",
      actorId: by.userId,
      userId: by.userId,
      client: by.client,
      detail: {
        clientId: id,
        name: client.name,
        grantsEnded: grants,
        people,
      },
    });
  }
  return findAdminClient(tx, id);
}

export async function changeAdminClientMaximum(
  tx: Transaction,
  id: string,
  maximumAccess: Access,
  by: OAuthAdmin,
): Promise<AdminOAuthClient | null> {
  await holdClientGrants(tx, id);
  const [client] = await adminClientRow(tx, id, "update");
  if (!client) return null;
  if (client.maximumAccess !== maximumAccess) {
    await tx
      .update(oauthClient)
      .set({ maximumAccess })
      .where(eq(oauthClient.id, id));
    await applyMaximumAccessChange(
      tx,
      { clientId: id, name: client.name, approvalId: null },
      client.maximumAccess,
      maximumAccess,
      by,
    );
  }
  return findAdminClient(tx, id);
}

export async function enableAdminClient(
  tx: Transaction,
  id: string,
  by: OAuthAdmin,
): Promise<AdminOAuthClient | null> {
  const [client] = await adminClientRow(tx, id);
  if (!client) return null;
  if (client.disabledAt !== null) {
    await tx
      .update(oauthClient)
      .set({ disabledAt: null })
      .where(eq(oauthClient.id, id));
    await audit(tx, {
      action: "oauthClientEnable",
      outcome: "success",
      actorId: by.userId,
      userId: by.userId,
      client: by.client,
      detail: { clientId: id, name: client.name },
    });
  }
  return findAdminClient(tx, id);
}

export async function rotateAdminClientSecret(
  tx: Transaction,
  id: string,
  by: OAuthAdmin,
): Promise<RotatedOAuthClientSecret | "oauth-client-public" | null> {
  const [client] = await adminClientRow(tx, id);
  if (!client) return null;
  if (client.method === "none") return "oauth-client-public";
  const { secret, hash } = newClientSecret();
  await tx
    .update(oauthClient)
    .set({ secretHash: hash })
    .where(eq(oauthClient.id, id));
  await audit(tx, {
    action: "oauthClientSecretRotate",
    outcome: "success",
    actorId: by.userId,
    userId: by.userId,
    client: by.client,
    detail: { clientId: id, name: client.name },
  });
  return { clientId: id, clientSecret: secret };
}
