import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import {
  clientIdPattern,
  mcpClientGrantTypes,
  type OAuthClientRegistration,
  type OAuthClientSummary,
  type OAuthRegisteredClient,
} from "@resolay/schema";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { one, type Queryable } from "../../db/client.ts";
import { oauthClient } from "../../db/schema.ts";
import { checkedRequest } from "../../events/checked-request.ts";
import type { EgressAllowList } from "../../events/egress.ts";
import { sameHash, sha256 } from "../secrets.ts";
import { newClientSecret } from "../tokens.ts";
import { redirectTargetOf } from "./redirect-uri.ts";

export type ClientRef =
  | { kind: "registered"; id: string }
  | { kind: "document"; url: string };

type SecretMethod = "client_secret_basic" | "client_secret_post";

export type OAuthClient = {
  id: string;
  name: string;
  redirectUris: readonly string[];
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
  client_name: z.string().trim().min(1).max(200),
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
}: Pick<OAuthClient, "id" | "name">): OAuthClientSummary {
  const host = clientRefOf(id)?.kind === "document" ? new URL(id).host : null;
  return { id, name, host };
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

export async function findClient(
  db: Queryable,
  id: string,
): Promise<OAuthClient | null> {
  const [row] = await db
    .select({
      id: oauthClient.id,
      name: oauthClient.name,
      redirectUris: oauthClient.redirectUris,
      authMethod: oauthClient.authMethod,
      secretHash: oauthClient.secretHash,
      document: sql<boolean>`${oauthClient.metadataExpiresAt} IS NOT NULL`,
      fresh: sql<boolean>`coalesce(${oauthClient.metadataExpiresAt} > now(), false)`,
    })
    .from(oauthClient)
    .where(eq(oauthClient.id, id));
  if (!row) return null;
  const held = { id: row.id, name: row.name, redirectUris: row.redirectUris };
  if (row.document) return { ...held, kind: "document", fresh: row.fresh };
  if (row.authMethod === "none" || row.secretHash === null) {
    return { ...held, kind: "public" };
  }
  return {
    ...held,
    kind: "secret",
    method: row.authMethod,
    secretHash: row.secretHash,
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

export async function fetchClientDocument(
  db: Queryable,
  url: string,
  allow: EgressAllowList,
): Promise<OAuthClient | null> {
  const answer = await checkedRequest(
    new URL(url),
    { method: "GET", headers: { accept: "application/json" }, body: "" },
    allow,
    { ...documentFetchLimits, responseBody: "complete" },
  );
  if (answer.kind === "failed" || answer.status !== 200 || !answer.readToEnd) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer.body.toString("utf8"));
  } catch {
    return null;
  }
  const document = ClientIdDocument.safeParse(parsed);
  if (
    !document.success ||
    document.data.client_id !== url ||
    document.data.redirect_uris.some((uri) => redirectTargetOf(uri) === null)
  ) {
    return null;
  }
  const lifetime = cacheLifetimeSeconds(answer.headers);
  const values = {
    name: document.data.client_name,
    redirectUris: document.data.redirect_uris,
    metadataExpiresAt: sql`now() + make_interval(secs => ${lifetime})`,
  };
  await db
    .insert(oauthClient)
    .values({ id: url, authMethod: "none", ...values })
    .onConflictDoUpdate({ target: oauthClient.id, set: values });
  return {
    id: url,
    name: values.name,
    redirectUris: values.redirectUris,
    kind: "document",
    fresh: lifetime > 0,
  };
}
