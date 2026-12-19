import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ActorId,
  accountSecurityPath,
  canSignInWithout,
  type IdentityLinkResult,
  LinkedIdentity,
  linkIdentityRoute,
  listIdentitiesRoute,
  type ProviderSlug,
  type SsoDenyReason,
  ssoCallbackRoute,
  ssoDenyDetail,
  ssoFlowCookieName,
  ssoStartRoute,
  unlinkIdentityRoute,
} from "@resolay/schema";
import { and, asc, eq, gt } from "drizzle-orm";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { audit } from "../../auth/audit.ts";
import { lockSignInPaths, passwordSignInOf } from "../../auth/sign-in-paths.ts";
import {
  authorizationRequest,
  claimsOfCallback,
  discoveryCache,
  OidcFlow,
} from "../../auth/sso/oidc.ts";
import {
  callbackUrl,
  clientSecretOf,
  findEnabledProvider,
  findProvider,
  type OidcProvider,
} from "../../auth/sso/providers.ts";
import { completeSso, type FlowIntent } from "../../auth/sso/sign-in.ts";
import type { Transaction } from "../../db/client.ts";
import { identityProvider, userIdentity } from "../../db/schema.ts";
import { open, type SecretKey, seal } from "../../secret-box.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeHuman,
  authorizeSession,
  clientInfo,
  setSessionCookie,
} from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";

const flowLifetimeSeconds = 10 * 60;

const FlowCookie = OidcFlow.extend({
  slug: z.string(),
  linkUserId: ActorId.nullable(),
  expiresAt: z.number(),
});
type FlowCookie = z.infer<typeof FlowCookie>;

function sealFlowCookie(key: SecretKey, cookie: FlowCookie): string {
  return seal(key, JSON.stringify(cookie)).toString("base64url");
}

function openFlowCookie(
  key: SecretKey,
  sealed: string | undefined,
): FlowCookie | null {
  if (sealed === undefined) return null;
  try {
    const plaintext = open(key, Buffer.from(sealed, "base64url"));
    const parsed = FlowCookie.safeParse(JSON.parse(plaintext));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

type LinkedIdentityRow = {
  id: string;
  subject: string;
  emailAtLink: string | null;
  linkedAt: Date;
  lastLoginAt: Date | null;
  providerId: string;
  providerSlug: string;
  providerDisplayName: string;
};

function toLinkedIdentity(row: LinkedIdentityRow): LinkedIdentity {
  return LinkedIdentity.parse({
    id: row.id,
    provider: {
      id: row.providerId,
      slug: row.providerSlug,
      displayName: row.providerDisplayName,
    },
    subject: row.subject,
    emailAtLink: row.emailAtLink,
    linkedAt: row.linkedAt.toISOString(),
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
  });
}

async function countEarliestIdentityAtProvider(
  tx: Transaction,
  userId: string,
  providerId: string,
): Promise<void> {
  const [earliest] = await tx
    .select({
      id: userIdentity.id,
      predatesOnePerProvider: userIdentity.predatesOnePerProvider,
    })
    .from(userIdentity)
    .where(
      and(
        eq(userIdentity.userId, userId),
        eq(userIdentity.providerId, providerId),
      ),
    )
    .orderBy(
      asc(userIdentity.predatesOnePerProvider),
      asc(userIdentity.linkedAt),
      asc(userIdentity.id),
    )
    .limit(1);
  if (earliest?.predatesOnePerProvider) {
    await tx
      .update(userIdentity)
      .set({ predatesOnePerProvider: false })
      .where(eq(userIdentity.id, earliest.id));
  }
}

export function registerSsoRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, secretKey, egressAllow }: AppDependencies,
): void {
  const appUrl = (path: string, query: Record<string, string> = {}) => {
    const url = new URL(path, publicUrl);
    url.search = new URLSearchParams(query).toString();
    return url.href;
  };
  const discover = discoveryCache(egressAllow);

  const recordAttempt = (
    c: Context<AppEnv>,
    intent: FlowIntent,
    providerId: string | null,
    outcome: "failure" | "denied",
    detail: Record<string, unknown>,
  ) =>
    audit(db, {
      action: intent.kind === "link" ? "ssoLink" : "ssoLogin",
      outcome,
      userId: intent.kind === "link" ? intent.userId : null,
      providerId,
      client: clientInfo(c),
      detail,
    });

  const readFlow = (c: Context<AppEnv>, slug: ProviderSlug) => {
    const flow = openFlowCookie(secretKey, getCookie(c, ssoFlowCookieName));
    deleteCookie(c, ssoFlowCookieName, {
      path: callbackUrl(publicUrl, slug).pathname,
    });
    return flow && flow.slug === slug && flow.expiresAt > Date.now()
      ? flow
      : null;
  };

  const startFlow = async (
    c: Context<AppEnv>,
    provider: OidcProvider,
    intent: FlowIntent,
  ): Promise<URL | null> => {
    const discovered = await discover(
      provider,
      clientSecretOf(provider, secretKey),
    );
    if (!discovered.ok) {
      await recordAttempt(c, intent, provider.id, "failure", {
        error: discovered.error,
      });
      return null;
    }
    const redirectUri = callbackUrl(publicUrl, provider.slug);
    const { url, flow } = await authorizationRequest(
      discovered.configuration,
      provider,
      redirectUri,
    );
    const cookie: FlowCookie = {
      ...flow,
      slug: provider.slug,
      linkUserId: intent.kind === "link" ? intent.userId : null,
      expiresAt: Date.now() + flowLifetimeSeconds * 1000,
    };
    setCookie(c, ssoFlowCookieName, sealFlowCookie(secretKey, cookie), {
      httpOnly: true,
      secure: publicUrl.protocol === "https:",
      sameSite: "Lax",
      path: redirectUri.pathname,
      maxAge: flowLifetimeSeconds,
    });
    return url;
  };

  app.openapi(ssoStartRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const provider = await findEnabledProvider(db, slug);
    if (!provider) return problem(c, "not-found");
    const url = await startFlow(c, provider, { kind: "sign-in" });
    if (!url) return problem(c, "sso-provider-unavailable");
    return c.redirect(url.href, 302);
  });

  app.openapi(linkIdentityRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { slug } = c.req.valid("param");
    const provider = await findEnabledProvider(db, slug);
    if (!provider) return problem(c, "not-found");
    const { user } = auth;
    if (user.breakGlass) {
      await audit(db, {
        action: "ssoLink",
        outcome: "denied",
        userId: user.id,
        providerId: provider.id,
        client: clientInfo(c),
        detail: { reason: "password-only" },
      });
      return problem(c, "sso-denied", {
        reason: "password-only" as const,
        detail: ssoDenyDetail["password-only"],
      });
    }
    const url = await startFlow(c, provider, { kind: "link", userId: user.id });
    if (!url) return problem(c, "sso-provider-unavailable");
    return c.json({ authorizationUrl: url.href }, 200);
  });

  app.openapi(ssoCallbackRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const { state } = c.req.valid("query");
    const flow = readFlow(c, slug);
    if (!flow) return problem(c, "sso-flow-missing");
    const intent: FlowIntent = flow.linkUserId
      ? { kind: "link", userId: flow.linkUserId }
      : { kind: "sign-in" };
    const sessionChanged =
      intent.kind === "link" && c.get("caller")?.actor.id !== intent.userId;
    const provider = await findProvider(db, slug);
    const showLinkResult = (result: IdentityLinkResult) =>
      c.redirect(appUrl(accountSecurityPath, { link: slug, result }), 302);
    const showRefusal = (reason: SsoDenyReason) =>
      intent.kind === "link" && !sessionChanged
        ? showLinkResult(reason)
        : c.redirect(appUrl("/sign-in", { denied: reason }), 302);
    const refuse = async (reason: SsoDenyReason) => {
      await recordAttempt(c, intent, provider?.id ?? null, "denied", {
        reason,
      });
      return showRefusal(reason);
    };
    if (state !== flow.state) return refuse("state-mismatch");
    if (sessionChanged) return refuse("session-changed");
    if (!provider?.enabled) return refuse("provider-disabled");
    const providerFailed = async (
      error: string,
      signInProblem: "sso-provider-unavailable" | "sso-failed",
    ) => {
      await recordAttempt(c, intent, provider.id, "failure", { error });
      return intent.kind === "link"
        ? showLinkResult("failed")
        : problem(c, signInProblem);
    };
    const discovered = await discover(
      provider,
      clientSecretOf(provider, secretKey),
    );
    if (!discovered.ok) {
      return providerFailed(discovered.error, "sso-provider-unavailable");
    }
    const currentUrl = callbackUrl(publicUrl, slug);
    currentUrl.search = new URL(c.req.url).search;
    const answer = await claimsOfCallback(
      discovered.configuration,
      provider,
      currentUrl,
      flow,
    );
    if (!answer.ok) return providerFailed(answer.error, "sso-failed");
    const result = await completeSso(db, {
      provider,
      claims: answer.claims,
      intent,
      client: clientInfo(c),
    });
    switch (result.outcome) {
      case "denied":
        return showRefusal(result.reason);
      case "linked":
        return showLinkResult("linked");
      case "signed-in":
        setSessionCookie(c, result.sessionId, publicUrl);
        return c.redirect(appUrl("/"), 302);
    }
  });

  app.openapi(listIdentitiesRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await db
      .select({
        id: userIdentity.id,
        subject: userIdentity.subject,
        emailAtLink: userIdentity.emailAtLink,
        linkedAt: userIdentity.linkedAt,
        lastLoginAt: userIdentity.lastLoginAt,
        providerId: identityProvider.id,
        providerSlug: identityProvider.slug,
        providerDisplayName: identityProvider.displayName,
      })
      .from(userIdentity)
      .innerJoin(
        identityProvider,
        eq(identityProvider.id, userIdentity.providerId),
      )
      .where(
        and(
          eq(userIdentity.userId, auth.user.id),
          start.after ? gt(userIdentity.id, start.after) : undefined,
        ),
      )
      .orderBy(asc(userIdentity.id))
      .limit(limit + 1);
    return c.json(pageOf(rows, limit, toLinkedIdentity), 200);
  });

  app.openapi(unlinkIdentityRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const userId = auth.user.id;
    const outcome = await db.transaction(async (tx) => {
      const paths = (await lockSignInPaths(tx, [userId])).get(userId);
      const target = paths?.identities.find((identity) => identity.id === id);
      if (!paths || !target) return "not-found" as const;
      const passwordSignIn = await passwordSignInOf(tx);
      const record = (
        result: { outcome: "success"; actorId: string } | { outcome: "denied" },
        detail: Record<string, unknown> = {},
      ) =>
        audit(tx, {
          action: "ssoUnlink",
          ...result,
          userId,
          providerId: target.providerId,
          client: clientInfo(c),
          detail: { identityId: id, ...detail },
        });
      if (!canSignInWithout(paths, passwordSignIn, (ref) => ref.id === id)) {
        await record({ outcome: "denied" }, { reason: "last-sign-in-method" });
        return "last-sign-in-method" as const;
      }
      await tx.delete(userIdentity).where(eq(userIdentity.id, id));
      await countEarliestIdentityAtProvider(tx, userId, target.providerId);
      await record({ outcome: "success", actorId: userId });
      return "unlinked" as const;
    });
    if (outcome !== "unlinked") return problem(c, outcome);
    return c.body(null, 204);
  });
}
