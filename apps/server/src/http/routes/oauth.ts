import { randomBytes } from "node:crypto";
import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ActorId,
  authorizationServerMetadataRoute,
  clientIdPattern,
  getOAuthConsentRoute,
  listOAuthGrantsRoute,
  mcpClientGrantTypes,
  mcpReadOnlyResourceMetadataRoute,
  mcpReadOnlyRoute,
  mcpResourceMetadataRoute,
  mcpRoute,
  OAuthAccess,
  OAuthClientRegistration,
  type OAuthConsent,
  OAuthDecision,
  type OAuthError,
  OAuthGrant,
  type OAuthRegistrationError,
  type OAuthTokenResponse,
  oauthAuthorizeRoute,
  oauthConsentPagePath,
  oauthDecisionRoute,
  oauthFormFieldNameMaxLength,
  oauthFormFieldValueMaxLength,
  oauthFormMaxFields,
  oauthRegisterRoute,
  oauthRevokeRoute,
  oauthScopeMaxItems,
  oauthScopeMaxLength,
  oauthTokenRoute,
  revokeOAuthGrantRoute,
  Scope,
  scopesHeldBy,
  signInReturnParameter,
} from "@resolay/schema";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { audit } from "../../auth/audit.ts";
import {
  type Access,
  capAccess,
  parseScope,
  scopeAnswerOf,
  tokenScopesOf,
  within,
} from "../../auth/oauth/access.ts";
import {
  endpointOfResource,
  grantRequestOf,
  madeIn,
  openConsent,
  type PendingAuthorization,
  parseAuthorizationRequest,
  type SignedIn,
  sealConsent,
  signedInAs,
  verifiesChallenge,
} from "../../auth/oauth/authorization.ts";
import {
  authenticates,
  type ClientPresentation,
  type ClientRef,
  clientListsRedirect,
  clientRefOf,
  clientSummaryOf,
  fetchClientDocument,
  findClient,
  type OAuthClient,
  registerClient,
} from "../../auth/oauth/clients.ts";
import {
  accessTokenLifetimeSeconds,
  applyRefresh,
  endGrant,
  type Grant,
  type IssuedPair,
  issueCode,
  issuePair,
  liveGrants,
  lockCodeGrant,
  lockGrantOfToken,
  lockRefresh,
  revokeGrant,
  spendCode,
} from "../../auth/oauth/grants.ts";
import {
  authorizationServerMetadata,
  issuerOf,
  protectedResourceMetadata,
} from "../../auth/oauth/metadata.ts";
import {
  allowedClientMaximum,
  readApproval,
  readOAuthClientPolicy,
  registrationOpen,
  type StoredPolicy,
} from "../../auth/oauth/policy.ts";
import {
  redirectTargetOf,
  redirectWith,
} from "../../auth/oauth/redirect-uri.ts";
import { refreshTransition } from "../../auth/oauth/refresh.ts";
import { grantScopes, isWorkspaceAdmin } from "../../auth/scopes.ts";
import { sameHash, sha256 } from "../../auth/secrets.ts";
import type { ClientInfo } from "../../auth/sessions.ts";
import { type Attempt, enforceFailureLimits } from "../../auth/throttle.ts";
import { issueAccessToken, revokeAccessToken } from "../../auth/tokens.ts";
import { connectableAgents } from "../../db/agents.ts";
import type { Database, Queryable, Transaction } from "../../db/client.ts";
import { actor, agent, oauthGrant } from "../../db/schema.ts";
import { readWorkspace } from "../../db/workspace.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeSession, clientInfo } from "../caller.ts";
import { problem } from "../problem.ts";

type Refusal =
  | { error: OAuthError["error"]; description?: string }
  | { error: "invalid_client"; description: string; retryAfter: number };

type Form = ReadonlyMap<string, string>;

const refusalStatus = {
  invalid_request: 400,
  invalid_client: 401,
  unsupported_grant_type: 400,
  invalid_scope: 400,
  invalid_grant: 400,
  invalid_target: 400,
} as const satisfies Record<OAuthError["error"], 400 | 401>;

const formMediaType = "application/x-www-form-urlencoded";

const unknownClientSecretHash = randomBytes(32);

function refuse(c: Context<AppEnv>, refusal: Refusal): Response {
  const body: OAuthError =
    refusal.description === undefined
      ? { error: refusal.error }
      : { error: refusal.error, error_description: refusal.description };
  if ("retryAfter" in refusal) {
    c.header("retry-after", String(refusal.retryAfter));
    return c.json(body, 429);
  }
  if (refusal.error === "invalid_client") {
    c.header("www-authenticate", 'Basic realm="resolay"');
  }
  return c.json(body, refusalStatus[refusal.error]);
}

const invalidForm: Refusal = {
  error: "invalid_request",
  description: `Send a ${formMediaType} body that names each parameter once.`,
};

async function formOf(c: Context<AppEnv>): Promise<Form | Refusal> {
  const mediaType = c.req.header("content-type")?.split(";")[0]?.trim();
  if (mediaType?.toLowerCase() !== formMediaType) return invalidForm;
  const params = new URLSearchParams(await c.req.text());
  if (params.size > oauthFormMaxFields) {
    return {
      error: "invalid_request",
      description: `Send at most ${oauthFormMaxFields} parameters.`,
    };
  }
  for (const [name, value] of params) {
    if (name.length > oauthFormFieldNameMaxLength) {
      return {
        error: "invalid_request",
        description: `Use at most ${oauthFormFieldNameMaxLength} characters per parameter name.`,
      };
    }
    if (value.length > oauthFormFieldValueMaxLength) {
      return {
        error: "invalid_request",
        description: `Use at most ${oauthFormFieldValueMaxLength} characters per parameter value.`,
      };
    }
  }
  const names = [...params.keys()];
  if (new Set(names).size !== names.length) return invalidForm;
  return new Map([...params].filter(([, value]) => value !== ""));
}

function scopeEntries(form: Form): string[] | Refusal {
  const scopes = (form.get("scope") ?? "").split(/[ ,]/).filter(Boolean);
  if (scopes.length > oauthScopeMaxItems) {
    return {
      error: "invalid_scope",
      description: `Send at most ${oauthScopeMaxItems} scope entries.`,
    };
  }
  if (scopes.some((name) => name.length > oauthScopeMaxLength)) {
    return {
      error: "invalid_scope",
      description: `Use at most ${oauthScopeMaxLength} characters per scope.`,
    };
  }
  return scopes;
}

function formDecoded(value: string): string | null {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return null;
  }
}

function basicClient(
  authorization: string,
): { clientId: string; secret: string } | null {
  const [, encoded] =
    /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization) ?? [];
  if (encoded === undefined) return null;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  const clientId = formDecoded(decoded.slice(0, colon));
  const secret = formDecoded(decoded.slice(colon + 1));
  return clientId === null || secret === null ? null : { clientId, secret };
}

function presentationOf(
  authorization: string | undefined,
  form: Form,
): ClientPresentation | Refusal {
  const clientId = form.get("client_id");
  const clientSecret = form.get("client_secret");
  const basic = authorization === undefined ? null : basicClient(authorization);
  if ([clientId, basic?.clientId].some((id) => id?.includes("\0"))) {
    return {
      error: "invalid_request",
      description: "Send a client_id without a NUL character.",
    };
  }
  if (authorization !== undefined) {
    if (
      clientSecret !== undefined ||
      (clientId !== undefined && clientId !== basic?.clientId)
    ) {
      return {
        error: "invalid_request",
        description:
          "Authenticate with HTTP Basic or with client_id and client_secret, not both. With HTTP Basic, client_id must repeat the same client ID.",
      };
    }
    return basic ? { ...basic, via: "basic" } : { error: "invalid_client" };
  }
  return clientId === undefined
    ? { error: "invalid_client" }
    : { clientId, via: "post", secret: clientSecret ?? null };
}

function attemptedClientId(presented: string): string {
  return clientIdPattern.test(presented)
    ? presented
    : `sha256:${sha256(presented).toString("hex")}`;
}

type Authentication<T> = { authenticated: T } | { refusedFor: string | null };

async function failureLimited<T>(
  tx: Transaction,
  clientId: string,
  from: ClientInfo,
  authenticate: () => Promise<Authentication<T>>,
): Promise<{ authenticated: T } | Refusal> {
  const attempt: Attempt = {
    action: "clientAuth",
    detail: { clientId: attemptedClientId(clientId) },
  };
  const blockedFor = await enforceFailureLimits(tx, attempt, from);
  if (blockedFor !== null) {
    return {
      error: "invalid_client",
      description: "Too many failed attempts",
      retryAfter: blockedFor,
    };
  }
  const result = await authenticate();
  if ("authenticated" in result) return result;
  await audit(tx, {
    action: "clientAuth",
    outcome: "failure",
    userId: result.refusedFor,
    client: from,
    detail: attempt.detail,
  });
  return { error: "invalid_client" };
}

async function whenAuthenticated<T>(
  c: Context<AppEnv>,
  db: Database,
  clientId: string,
  secretMatches: boolean,
  authenticate: (tx: Transaction) => Promise<Authentication<T>>,
  work: (tx: Transaction, authenticated: T) => Promise<Response>,
): Promise<Response> {
  if (secretMatches) {
    const answer = await db.transaction(async (tx) => {
      const result = await authenticate(tx);
      return "authenticated" in result ? work(tx, result.authenticated) : null;
    });
    if (answer !== null) return answer;
  }
  return db.transaction(async (tx) => {
    const result = await failureLimited(tx, clientId, clientInfo(c), () =>
      authenticate(tx),
    );
    return "error" in result
      ? refuse(c, result)
      : work(tx, result.authenticated);
  });
}

async function authenticateAgent(
  db: Queryable,
  clientId: string,
  secret: string,
  lock?: "no key update",
): Promise<Authentication<string>> {
  const query = db
    .select({
      id: agent.actorId,
      secretHash: agent.clientSecretHash,
      deactivatedAt: actor.deactivatedAt,
    })
    .from(agent)
    .innerJoin(actor, eq(actor.id, agent.actorId))
    .where(eq(agent.clientId, clientId));
  const [client] = lock ? await query.for(lock, { of: agent }) : await query;
  const secretMatches = sameHash(
    sha256(secret),
    client?.secretHash ?? unknownClientSecretHash,
  );
  return client && secretMatches && client.deactivatedAt === null
    ? { authenticated: client.id }
    : { refusedFor: client?.id ?? null };
}

async function asClient(
  c: Context<AppEnv>,
  db: Database,
  { clientId, secret }: ClientPresentation,
  work: (tx: Transaction, agentId: string) => Promise<Response>,
): Promise<Response> {
  if (secret === null) return refuse(c, { error: "invalid_client" });
  const unlocked = await authenticateAgent(db, clientId, secret);
  return whenAuthenticated(
    c,
    db,
    clientId,
    "authenticated" in unlocked,
    (tx) => authenticateAgent(tx, clientId, secret, "no key update"),
    work,
  );
}

const onlyClientCredentials: Refusal = {
  error: "unsupported_grant_type",
  description: "The only grant is client_credentials.",
};

function requestedScopes(form: Form, entries: string[]): Scope[] | Refusal {
  const grantType = form.get("grant_type");
  if (grantType === undefined) {
    return { error: "invalid_request", description: "grant_type is missing." };
  }
  if (grantType !== "client_credentials") return onlyClientCredentials;
  const names = new Set<string>(
    (form.has("scope") ? entries : ["write"]).flatMap((name) =>
      name === "write" ? tokenScopesOf.full : name,
    ),
  );
  if (names.size === 0) {
    return { error: "invalid_request", description: "scope has no entry." };
  }
  const held = scopesHeldBy("agent");
  const known = Scope.options.filter((scope) => names.has(scope));
  const grant = grantScopes(held, known);
  if (known.length !== names.size || !grant.granted) {
    return {
      error: "invalid_scope",
      description: `An agent holds at most ${[...held].join(", ")}.`,
    };
  }
  return grant.scopes;
}

const invalidGrant: Refusal = { error: "invalid_grant" };

function tokenAnswer(
  c: Context<AppEnv>,
  pair: IssuedPair,
  access: Access,
): Response {
  return c.json(
    {
      access_token: pair.accessToken,
      token_type: "Bearer",
      expires_in: accessTokenLifetimeSeconds,
      scope: scopeAnswerOf(access),
      refresh_token: pair.refreshToken,
    } satisfies OAuthTokenResponse,
    200,
  );
}

function asMcpClient<Held>(
  c: Context<AppEnv>,
  db: Database,
  unlocked: OAuthClient,
  presented: ClientPresentation,
  hold: (tx: Transaction) => Promise<Held>,
  work: (tx: Transaction, client: OAuthClient, held: Held) => Promise<Response>,
): Promise<Response> {
  return whenAuthenticated(
    c,
    db,
    presented.clientId,
    authenticates(unlocked, presented),
    async (tx) => {
      const held = await hold(tx);
      const client = await findClient(tx, presented.clientId, "share");
      return client && authenticates(client, presented)
        ? { authenticated: { client, held } }
        : { refusedFor: null };
    },
    (tx, { client, held }) => work(tx, client, held),
  );
}

const blockedGrant: Refusal = {
  error: "invalid_grant",
  description: "A workspace admin has not allowed this client.",
};

const pageTexts = {
  malformed:
    "This sign-in request is incomplete or malformed. Start connecting again from the app.",
  "unknown-client":
    "Resolay does not know this app, or could not read its description. Start connecting again from the app.",
  "redirect-uri":
    "This app asked to send the approval to an address it has not registered, so Resolay stopped here.",
  "foreign-origin":
    "This answer did not come from a Resolay page, so it was not accepted.",
  "signed-out": "You are signed out. Start connecting again from the app.",
  expired:
    "This request expired, or was made in another sign-in or for another account. Start connecting again from the app.",
  "access-exceeded": "The app did not ask for full access.",
  "agent-not-available":
    "Only a workspace admin can connect an app as an agent, and only as an active one. Nothing was connected. Start connecting again from the app.",
  "agent-in-private-team":
    "This agent has joined a private team that you have not joined, so only a workspace owner can connect an app as it. Nothing was connected. Start connecting again from the app.",
  "client-not-allowed":
    "A workspace admin decides which apps may connect to Resolay. Ask an admin to allow this one.",
} as const;

function refusalPage(
  c: Context<AppEnv>,
  webApp: AppDependencies["webApp"],
  reason: keyof typeof pageTexts,
  status: 400 | 401 | 403 = 400,
): Response {
  const styles =
    webApp?.indexHtml.match(/<link rel="stylesheet"[^>]*>/g)?.join("\n") ?? "";
  const clientBlocked = reason === "client-not-allowed";
  const heading = clientBlocked
    ? "This app cannot connect"
    : "Connecting the app stopped";
  return c.html(
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Resolay</title>
${webApp ? '<script src="/appearance.js"></script>' : ""}${styles}</head>
<body><main class="grid min-h-dvh place-items-center px-4 py-12"><div class="w-full max-w-sm">
<h1 class="text-lg font-semibold tracking-tight break-words">${heading}</h1>
<p class="mt-1 text-ink-muted">${pageTexts[reason]}</p>
${clientBlocked ? '<a class="underline" href="/">Go to Resolay</a>' : ""}
</div></main></body>
</html>
`,
    clientBlocked ? 403 : status,
  );
}

function registerTokenAndRevokeRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, oauthSignIn }: AppDependencies,
): void {
  const isGrantResource = (form: Form, grant: Grant) => {
    const resource = form.get("resource");
    return (
      resource === undefined ||
      endpointOfResource(publicUrl, resource) === grant.endpoint
    );
  };

  const exchangeCode = async (
    c: Context<AppEnv>,
    tx: Transaction,
    client: OAuthClient,
    form: Form,
    held: Awaited<ReturnType<typeof lockCodeGrant>>,
    policy: StoredPolicy,
  ): Promise<Response> => {
    const code = form.get("code");
    const redirectUri = form.get("redirect_uri");
    const verifier = form.get("code_verifier");
    if (!code || !redirectUri || !verifier) {
      return refuse(c, {
        error: "invalid_request",
        description: "code, redirect_uri, and code_verifier are required.",
      });
    }
    const spent = await spendCode(tx, code, held);
    if (!spent && client.registration === "document")
      return refuse(c, invalidGrant);
    const maximum = await allowedClientMaximum(
      tx,
      client,
      spent?.redirectUri ?? null,
      policy,
    );
    if (maximum === null) return refuse(c, blockedGrant);
    if (
      !spent?.live ||
      !spent.personActive ||
      spent.grant.clientId !== client.id ||
      spent.redirectUri !== redirectUri ||
      !verifiesChallenge(verifier, spent.codeChallenge)
    ) {
      return refuse(c, invalidGrant);
    }
    if (!isGrantResource(form, spent.grant)) {
      return refuse(c, { error: "invalid_target" });
    }
    const access = capAccess(spent.grant.access, maximum);
    const pair = await issuePair(tx, spent.grant, access);
    return tokenAnswer(c, pair, access);
  };

  const refreshPair = async (
    c: Context<AppEnv>,
    tx: Transaction,
    client: OAuthClient,
    form: Form,
    locked: Awaited<ReturnType<typeof lockRefresh>>,
    policy: StoredPolicy,
  ): Promise<Response> => {
    const presented = form.get("refresh_token");
    if (!presented) {
      return refuse(c, {
        error: "invalid_request",
        description: "refresh_token is missing.",
      });
    }
    if (!locked && client.registration === "document")
      return refuse(c, invalidGrant);
    const transition =
      locked && refreshTransition(locked.presented, client.id, locked.at);
    if (locked && transition?.kind === "end-grant") {
      await endGrant(tx, locked.grant, {
        by: null,
        from: clientInfo(c),
        reason: "refresh-reuse",
      });
      return refuse(c, invalidGrant);
    }
    const maximum = await allowedClientMaximum(
      tx,
      client,
      locked?.grant.redirectUri ?? null,
      policy,
    );
    if (maximum === null) return refuse(c, blockedGrant);
    if (
      !locked ||
      !transition ||
      transition.kind === "refuse" ||
      transition.kind === "end-grant"
    ) {
      return refuse(c, invalidGrant);
    }
    if (!isGrantResource(form, locked.grant)) {
      return refuse(c, { error: "invalid_target" });
    }
    const scope = form.get("scope");
    const asked = scope === undefined ? locked.grant.access : parseScope(scope);
    if (asked === null || !within(asked, locked.grant.access)) {
      return refuse(c, {
        error: "invalid_scope",
        description: `This grant holds at most ${scopeAnswerOf(locked.grant.access)}.`,
      });
    }
    const access = capAccess(asked, maximum);
    const pair = await applyRefresh(tx, locked, transition, access);
    return tokenAnswer(c, pair, access);
  };

  app.post(oauthTokenRoute.path, async (c) => {
    const form = await formOf(c);
    if ("error" in form) return refuse(c, form);
    const grantType = form.get("grant_type");
    if (
      !oauthSignIn &&
      mcpClientGrantTypes.some((type) => type === grantType)
    ) {
      return refuse(c, onlyClientCredentials);
    }
    const entries = scopeEntries(form);
    if (!Array.isArray(entries)) return refuse(c, entries);
    const presented = presentationOf(c.req.header("authorization"), form);
    if ("error" in presented) return refuse(c, presented);
    const client = await findClient(db, presented.clientId);
    if (client) {
      switch (grantType) {
        case "authorization_code": {
          const code = form.get("code");
          return asMcpClient(
            c,
            db,
            client,
            presented,
            async (tx) => {
              const policy = await readOAuthClientPolicy(tx, { lock: "share" });
              return {
                policy,
                held: code ? await lockCodeGrant(tx, code) : null,
              };
            },
            (tx, current, { policy, held }) =>
              exchangeCode(c, tx, current, form, held, policy),
          );
        }
        case "refresh_token": {
          const refresh = form.get("refresh_token");
          return asMcpClient(
            c,
            db,
            client,
            presented,
            async (tx) => {
              const policy = await readOAuthClientPolicy(tx, { lock: "share" });
              return {
                policy,
                locked: refresh ? await lockRefresh(tx, refresh) : null,
              };
            },
            (tx, current, { policy, locked }) =>
              refreshPair(c, tx, current, form, locked, policy),
          );
        }
        default:
          return asMcpClient(
            c,
            db,
            client,
            presented,
            async () => null,
            async () =>
              grantType === undefined
                ? refuse(c, {
                    error: "invalid_request",
                    description: "grant_type is missing.",
                  })
                : refuse(c, {
                    error: "unsupported_grant_type",
                    description:
                      "An MCP client's grants are authorization_code and refresh_token.",
                  }),
          );
      }
    }
    return asClient(c, db, presented, async (tx, agentId) => {
      const scopes = requestedScopes(form, entries);
      if (!Array.isArray(scopes)) return refuse(c, scopes);
      const { secret, expiresIn } = await issueAccessToken(tx, agentId, scopes);
      return c.json(
        {
          access_token: secret,
          token_type: "Bearer",
          expires_in: expiresIn,
          scope: scopes.join(" "),
        } satisfies OAuthTokenResponse,
        200,
      );
    });
  });

  app.post(oauthRevokeRoute.path, async (c) => {
    const form = await formOf(c);
    if ("error" in form) return refuse(c, form);
    const presented = presentationOf(c.req.header("authorization"), form);
    if ("error" in presented) return refuse(c, presented);
    const client = await findClient(db, presented.clientId);
    if (client) {
      const token = form.get("token");
      return asMcpClient(
        c,
        db,
        client,
        presented,
        (tx) => (token ? lockGrantOfToken(tx, token) : Promise.resolve(null)),
        async (tx, current, grant) => {
          if (token === undefined) {
            return refuse(c, {
              error: "invalid_request",
              description: "token is missing.",
            });
          }
          if (grant?.clientId === current.id) {
            await endGrant(tx, grant, { by: null, from: clientInfo(c) });
          }
          return c.body(null, 200);
        },
      );
    }
    return asClient(c, db, presented, async (tx, agentId) => {
      const token = form.get("token");
      if (token === undefined) {
        return refuse(c, {
          error: "invalid_request",
          description: "token is missing.",
        });
      }
      await revokeAccessToken(tx, agentId, token);
      return c.body(null, 200);
    });
  });
}

function authorizationClients({ db, egressAllow }: AppDependencies) {
  const resolveClient = async (
    ref: ClientRef,
  ): Promise<OAuthClient | "client-not-allowed" | null> => {
    if (ref.kind === "registered") return findClient(db, ref.id);
    const resolved = await db.transaction(async (tx) => {
      const policy = await readOAuthClientPolicy(tx, { lock: "share" });
      if (
        policy === "registeredOnly" &&
        (await readApproval(tx, ref.url, { lock: "share" }))?.disabledAt !==
          null
      ) {
        return { client: "client-not-allowed" as const };
      }
      const known = await findClient(tx, ref.url);
      if (known?.kind === "document" && known.fresh) return { client: known };
      return {
        fetching: Promise.allSettled([
          fetchClientDocument(db, ref.url, egressAllow),
        ]),
      };
    });
    if (!resolved.fetching) return resolved.client;
    const [result] = await resolved.fetching;
    if (result.status === "rejected") throw result.reason;
    return result.value;
  };

  const clientSendingTo = async (
    ref: ClientRef | null,
    redirectUri: string,
  ): Promise<
    OAuthClient | "unknown-client" | "redirect-uri" | "client-not-allowed"
  > => {
    const resolved = ref && (await resolveClient(ref));
    if (!resolved) return "unknown-client";
    if (typeof resolved === "string") return resolved;
    return db.transaction(async (tx) => {
      const policy = await readOAuthClientPolicy(tx, { lock: "share" });
      const client = await findClient(tx, resolved.id, "share");
      if (!client) return "unknown-client";
      if (!clientListsRedirect(client, redirectUri)) return "redirect-uri";
      return (await allowedClientMaximum(tx, client, redirectUri, policy)) !==
        null
        ? client
        : "client-not-allowed";
    });
  };
  return clientSendingTo;
}

function registerSignInRoutes(
  app: OpenAPIHono<AppEnv>,
  dependencies: AppDependencies,
): void {
  const { db, publicUrl, secretKey, now, webApp } = dependencies;
  const issuer = issuerOf(publicUrl);
  const clientSendingTo = authorizationClients(dependencies);

  const backToClient = (
    c: Context<AppEnv>,
    pending: Pick<PendingAuthorization, "redirectUri" | "state">,
    answer: { code: string } | { error: string },
  ) =>
    c.redirect(
      redirectWith(pending.redirectUri, {
        ...answer,
        state: pending.state,
        iss: issuer,
      }),
      302,
    );

  const signedIn = (c: Context<AppEnv>): SignedIn | null => {
    const caller = c.get("caller");
    return caller?.credential.kind === "session"
      ? signedInAs(caller.actor.id, caller.credential.sessionId)
      : null;
  };

  const toConsentPage = (
    c: Context<AppEnv>,
    pending: PendingAuthorization,
  ): Response => {
    const consent = new URL(oauthConsentPagePath, publicUrl);
    consent.searchParams.set("request", sealConsent(secretKey, pending, now()));
    return c.redirect(consent.href, 302);
  };

  const issue = async (
    c: Context<AppEnv>,
    pending: PendingAuthorization,
    approved: Pick<Grant, "access" | "agentId">,
  ): Promise<Response> => {
    const issuance = await db.transaction((tx) =>
      issueCode(tx, pending, approved, clientInfo(c)),
    );
    switch (issuance.outcome) {
      case "issued":
        return backToClient(c, pending, { code: issuance.code });
      case "signed-out":
        return refusalPage(c, webApp, "signed-out", 401);
      case "agent-not-available":
      case "agent-in-private-team":
        return refusalPage(c, webApp, issuance.outcome, 403);
      case "client-not-allowed":
        return refusalPage(c, webApp, "client-not-allowed");
    }
  };

  for (const [route, endpoint] of [
    [mcpResourceMetadataRoute, mcpRoute.path],
    [mcpReadOnlyResourceMetadataRoute, mcpReadOnlyRoute.path],
  ] as const) {
    app.openapi(route, (c) =>
      c.json(protectedResourceMetadata(publicUrl, endpoint), 200),
    );
  }
  app.openapi(authorizationServerMetadataRoute, async (c) => {
    const workspace = dependencies.oauthClientRegistration
      ? await readWorkspace(db)
      : null;
    c.header("Cache-Control", "no-store");
    return c.json(
      authorizationServerMetadata(publicUrl, {
        clientRegistration: registrationOpen(
          dependencies,
          workspace?.settings.oauthClientPolicy,
        ),
      }),
      200,
    );
  });

  app.post(oauthRegisterRoute.path, async (c) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    return db.transaction(async (tx) => {
      const policy = (await readWorkspace(tx, { lock: "share" }))?.settings
        .oauthClientPolicy;
      if (!registrationOpen(dependencies, policy)) {
        return problem(c, "not-found");
      }
      const refused = (
        error: OAuthRegistrationError["error"],
        description: string,
      ) =>
        c.json(
          {
            error,
            error_description: description,
          } satisfies OAuthRegistrationError,
          400,
        );
      const registration = OAuthClientRegistration.safeParse(body);
      if (!registration.success) {
        return registration.error.issues.some(
          (issue) => issue.path[0] === "redirect_uris",
        )
          ? refused("invalid_redirect_uri", "Name 1 to 20 redirect URIs.")
          : refused(
              "invalid_client_metadata",
              "Send a JSON object with client_name and redirect_uris. grant_types, when sent, is authorization_code and refresh_token; response_types is code; token_endpoint_auth_method is none, client_secret_basic, or client_secret_post.",
            );
      }
      if (
        registration.data.redirect_uris.some(
          (uri) => redirectTargetOf(uri) === null,
        )
      ) {
        return refused(
          "invalid_redirect_uri",
          "Each redirect URI is https, http on a loopback host, or a private-use scheme with a dot, without a fragment and without code, state, iss, error, error_description, or error_uri in its query.",
        );
      }
      return c.json(await registerClient(tx, registration.data), 201);
    });
  });

  app.get(oauthAuthorizeRoute.path, async (c) => {
    const url = new URL(c.req.url);
    const request = parseAuthorizationRequest(url);
    if (!request) return refusalPage(c, webApp, "malformed");
    const session = signedIn(c);
    if (session === null) {
      const signIn = new URL("/sign-in", publicUrl);
      signIn.searchParams.set(
        signInReturnParameter,
        `${url.pathname}${url.search}`,
      );
      return c.redirect(signIn.href, 302);
    }
    const client = await clientSendingTo(request.client, request.redirectUri);
    if (typeof client === "string") return refusalPage(c, webApp, client);
    const asked = grantRequestOf(publicUrl, request);
    if (typeof asked === "string") {
      return backToClient(c, request, { error: asked });
    }
    return toConsentPage(c, {
      ...session,
      clientId: client.id,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      state: request.state,
      ...asked,
    });
  });

  app.post(oauthDecisionRoute.path, async (c) => {
    if (c.req.header("origin") !== publicUrl.origin) {
      return refusalPage(c, webApp, "foreign-origin", 403);
    }
    const session = signedIn(c);
    if (session === null) return refusalPage(c, webApp, "signed-out", 401);
    const form = await formOf(c);
    if ("error" in form) return refusalPage(c, webApp, "malformed");
    const sealed = form.get("request");
    const decision = OAuthDecision.safeParse(form.get("decision"));
    const access = OAuthAccess.safeParse(form.get("access") ?? "read");
    const agentId = ActorId.nullable().safeParse(form.get("agent") ?? null);
    if (
      sealed === undefined ||
      !decision.success ||
      !access.success ||
      !agentId.success ||
      (decision.data === "approve" && agentId.data !== null) ||
      (decision.data === "approve-as-agent" && agentId.data === null)
    ) {
      return refusalPage(c, webApp, "malformed");
    }
    const pending = openConsent(secretKey, sealed, now());
    if (!pending || !madeIn(pending, session)) {
      return refusalPage(c, webApp, "expired");
    }
    const client = await clientSendingTo(
      clientRefOf(pending.clientId),
      pending.redirectUri,
    );
    if (typeof client === "string") return refusalPage(c, webApp, client);
    if (decision.data === "cancel") {
      return backToClient(c, pending, { error: "access_denied" });
    }
    if (!within(access.data, pending.access)) {
      return refusalPage(c, webApp, "access-exceeded");
    }
    return issue(c, pending, {
      access: access.data,
      agentId: agentId.data,
    });
  });
}

export function registerOAuthRoutes(
  app: OpenAPIHono<AppEnv>,
  dependencies: AppDependencies,
): void {
  registerTokenAndRevokeRoutes(app, dependencies);
  if (dependencies.oauthSignIn) registerSignInRoutes(app, dependencies);
  else app.all("/oauth/*", (c) => problem(c, "not-found"));
}

export function registerOAuthConsentRoute(
  app: OpenAPIHono<AppEnv>,
  dependencies: AppDependencies,
): void {
  const { db, secretKey, now } = dependencies;
  app.openapi(getOAuthConsentRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { request } = c.req.valid("query");
    const pending = openConsent(secretKey, request, now());
    if (
      !pending ||
      !madeIn(pending, signedInAs(auth.user.id, auth.sessionId))
    ) {
      return problem(c, "not-found");
    }
    return db.transaction(async (tx) => {
      const policy = await readOAuthClientPolicy(tx, { lock: "share" });
      const client = await findClient(tx, pending.clientId, "share");
      const target = redirectTargetOf(pending.redirectUri);
      if (!client || !target) return problem(c, "not-found");
      const maximumAccess = await allowedClientMaximum(
        tx,
        client,
        pending.redirectUri,
        policy,
      );
      if (maximumAccess === null) return problem(c, "client-not-allowed");
      if (
        policy === "registeredOnly" &&
        !clientListsRedirect(client, pending.redirectUri)
      )
        return problem(c, "not-found");
      return c.json(
        {
          client: clientSummaryOf(client),
          redirectHost: target.host,
          redirectAppScheme: target.appScheme,
          loopbackRedirect: target.loopback,
          account: { name: auth.user.displayName, email: auth.user.email },
          resource: pending.endpoint,
          access: capAccess(pending.access, maximumAccess),
          maximumAccess,
          ...(isWorkspaceAdmin(auth.user) && {
            agents: await connectableAgents(tx, auth.user.id),
          }),
        } satisfies OAuthConsent,
        200,
      );
    });
  });
}

export function registerOAuthGrantRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(listOAuthGrantsRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const grants = await liveGrants(db, eq(oauthGrant.userId, auth.user.id));
    return c.json(
      { data: grants.map((grant) => OAuthGrant.parse(grant)) },
      200,
    );
  });

  app.openapi(revokeOAuthGrantRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const revoked = await revokeGrant(
      db,
      id,
      eq(oauthGrant.userId, auth.user.id),
      { by: auth.user.id, from: clientInfo(c) },
    );
    if (!revoked) return problem(c, "not-found");
    return c.body(null, 204);
  });
}
