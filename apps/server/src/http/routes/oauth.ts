import { randomBytes } from "node:crypto";
import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  clientIdPattern,
  type OAuthError,
  type OAuthTokenResponse,
  oauthFormFieldNameMaxLength,
  oauthFormFieldValueMaxLength,
  oauthFormMaxFields,
  oauthRevokeRoute,
  oauthScopeMaxItems,
  oauthScopeMaxLength,
  oauthTokenRoute,
  Scope,
  scopesHeldBy,
} from "@resolay/schema";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { audit } from "../../auth/audit.ts";
import { grantScopes } from "../../auth/scopes.ts";
import { sameHash, sha256 } from "../../auth/secrets.ts";
import type { ClientInfo } from "../../auth/sessions.ts";
import { type Attempt, enforceFailureLimits } from "../../auth/throttle.ts";
import { issueAccessToken, revokeAccessToken } from "../../auth/tokens.ts";
import type { Database, Transaction } from "../../db/client.ts";
import { actor, agent } from "../../db/schema.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, clientInfo } from "../caller.ts";
import { jsonPointer, problem } from "../problem.ts";

type Refusal =
  | { field: string; detail: string }
  | { error: OAuthError["error"]; description?: string }
  | { error: "invalid_client"; description: string; retryAfter: number };

type Form = ReadonlyMap<string, string>;

type PresentedClient = { clientId: string; clientSecret: string };

const refusalStatus = {
  invalid_request: 400,
  invalid_client: 401,
  unsupported_grant_type: 400,
  invalid_scope: 400,
} as const satisfies Record<OAuthError["error"], 400 | 401>;

const formMediaType = "application/x-www-form-urlencoded";

const unknownClientSecretHash = randomBytes(32);

function refuse(c: Context<AppEnv>, refusal: Refusal): Response {
  if ("field" in refusal) {
    return formValidationProblem(
      c,
      jsonPointer([refusal.field]),
      refusal.detail,
    );
  }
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

function formValidationProblem(
  c: Context<AppEnv>,
  pointer: string,
  detail: string,
) {
  return problem(c, "validation", {
    errors: [{ in: "body", pointer, detail }],
  });
}

async function formOf(c: Context<AppEnv>): Promise<Form | Response | null> {
  const mediaType = c.req.header("content-type")?.split(";")[0]?.trim();
  if (mediaType?.toLowerCase() !== formMediaType) return null;
  const params = new URLSearchParams(await c.req.text());
  if (params.size > oauthFormMaxFields) {
    return formValidationProblem(
      c,
      "",
      `Send at most ${oauthFormMaxFields} parameters.`,
    );
  }
  for (const [name, value] of params) {
    if (name.length > oauthFormFieldNameMaxLength) {
      return formValidationProblem(
        c,
        "",
        `Use at most ${oauthFormFieldNameMaxLength} characters per parameter name.`,
      );
    }
    if (value.length > oauthFormFieldValueMaxLength) {
      return formValidationProblem(
        c,
        jsonPointer([name]),
        `Use at most ${oauthFormFieldValueMaxLength} characters per parameter value.`,
      );
    }
  }
  const names = [...params.keys()];
  if (new Set(names).size !== names.length) return null;
  return new Map([...params].filter(([, value]) => value !== ""));
}

function formDecoded(value: string): string | null {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return null;
  }
}

function basicClient(authorization: string): PresentedClient | null {
  const [, encoded] =
    /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization) ?? [];
  if (encoded === undefined) return null;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  const clientId = formDecoded(decoded.slice(0, colon));
  const clientSecret = formDecoded(decoded.slice(colon + 1));
  return clientId === null || clientSecret === null
    ? null
    : { clientId, clientSecret };
}

function presentedClient(
  authorization: string | undefined,
  form: Form,
): PresentedClient | Refusal {
  const clientId = form.get("client_id");
  const clientSecret = form.get("client_secret");
  if (authorization !== undefined) {
    if (clientId !== undefined || clientSecret !== undefined) {
      return {
        error: "invalid_request",
        description:
          "Authenticate with HTTP Basic or with client_id and client_secret, not both.",
      };
    }
    return basicClient(authorization) ?? { error: "invalid_client" };
  }
  return clientId === undefined || clientSecret === undefined
    ? { error: "invalid_client" }
    : { clientId, clientSecret };
}

function attemptedClientId(presented: string): string {
  return clientIdPattern.test(presented)
    ? presented
    : `sha256:${sha256(presented).toString("hex")}`;
}

async function authenticateClient(
  tx: Transaction,
  presented: PresentedClient,
  from: ClientInfo,
): Promise<{ agentId: string } | Refusal> {
  const attempt: Attempt = {
    action: "clientAuth",
    detail: { clientId: attemptedClientId(presented.clientId) },
  };
  const blockedFor = await enforceFailureLimits(tx, attempt, from);
  if (blockedFor !== null) {
    return {
      error: "invalid_client",
      description: "Too many failed attempts",
      retryAfter: blockedFor,
    };
  }
  const [client] = await tx
    .select({
      id: agent.actorId,
      secretHash: agent.clientSecretHash,
      deactivatedAt: actor.deactivatedAt,
    })
    .from(agent)
    .innerJoin(actor, eq(actor.id, agent.actorId))
    .where(eq(agent.clientId, presented.clientId))
    .for("no key update", { of: agent });
  const secretMatches = sameHash(
    sha256(presented.clientSecret),
    client?.secretHash ?? unknownClientSecretHash,
  );
  if (client && secretMatches && client.deactivatedAt === null) {
    return { agentId: client.id };
  }
  await audit(tx, {
    action: "clientAuth",
    outcome: "failure",
    userId: client?.id ?? null,
    client: from,
    detail: attempt.detail,
  });
  return { error: "invalid_client" };
}

async function asClient(
  c: Context<AppEnv>,
  db: Database,
  work: (tx: Transaction, agentId: string, form: Form) => Promise<Response>,
): Promise<Response> {
  const form = await formOf(c);
  if (!form) {
    return refuse(c, {
      error: "invalid_request",
      description: `Send a ${formMediaType} body that names each parameter once.`,
    });
  }
  if (form instanceof Response) return form;
  const presented = presentedClient(c.req.header("authorization"), form);
  if (!("clientId" in presented)) return refuse(c, presented);
  return db.transaction(async (tx) => {
    const client = await authenticateClient(tx, presented, clientInfo(c));
    return !("agentId" in client)
      ? refuse(c, client)
      : work(tx, client.agentId, form);
  });
}

function requestedScopes(form: Form): Scope[] | Refusal {
  const grantType = form.get("grant_type");
  if (grantType === undefined) {
    return { error: "invalid_request", description: "grant_type is missing." };
  }
  if (grantType !== "client_credentials") {
    return {
      error: "unsupported_grant_type",
      description: "The only grant is client_credentials.",
    };
  }
  const entries = (form.get("scope") ?? "")
    .split(/[ ,]/)
    .filter((name) => name !== "");
  if (entries.length > oauthScopeMaxItems) {
    return {
      field: "scope",
      detail: `Send at most ${oauthScopeMaxItems} scope entries.`,
    };
  }
  if (entries.some((name) => name.length > oauthScopeMaxLength)) {
    return {
      field: "scope",
      detail: `Use at most ${oauthScopeMaxLength} characters per scope.`,
    };
  }
  const names = new Set(entries);
  if (names.size === 0) {
    return { error: "invalid_request", description: "scope is missing." };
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

export function registerOAuthRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.post(oauthTokenRoute.path, (c) =>
    asClient(c, db, async (tx, agentId, form) => {
      const scopes = requestedScopes(form);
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
    }),
  );

  app.post(oauthRevokeRoute.path, (c) =>
    asClient(c, db, async (tx, agentId, form) => {
      const token = form.get("token");
      if (token === undefined) {
        return refuse(c, {
          error: "invalid_request",
          description: "token is missing.",
        });
      }
      await revokeAccessToken(tx, agentId, token);
      return c.body(null, 200);
    }),
  );
}
