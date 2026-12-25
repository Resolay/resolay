import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  canSignInWithout,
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
import { sessionHashOf } from "../../auth/sessions.ts";
import {
  holdPasswordSignIn,
  lockSignInPaths,
} from "../../auth/sign-in-paths.ts";
import { discardFlow, recordFlow, SsoFlowId } from "../../auth/sso/flows.ts";
import {
  authorizationRequest,
  claimsOfCallback,
  discoveryCache,
  OidcFlow,
} from "../../auth/sso/oidc.ts";
import {
  bindingOf,
  callbackUrl,
  clientSecretOf,
  enabledWith,
  findProvider,
  type OidcProvider,
} from "../../auth/sso/providers.ts";
import type { Transaction } from "../../db/client.ts";
import { lockUserAccount } from "../../db/locks.ts";
import { identityProvider, userIdentity } from "../../db/schema.ts";
import { open, type SecretKey, seal } from "../../secret-box.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeHuman,
  authorizeSession,
  clientInfo,
} from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";
import {
  ReturnPath,
  returnPathOf,
  type SsoAttempt,
  ssoCompletion,
} from "../sso-completion.ts";
import { type FlowStart, SessionLink, samlFlow } from "./saml.ts";

const flowLifetimeSeconds = 10 * 60;

const FlowCookie = OidcFlow.extend({
  slug: z.string(),
  flowId: SsoFlowId,
  link: SessionLink.nullable(),
  returnTo: ReturnPath.nullable().default(null),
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
  const discover = discoveryCache(egressAllow);
  const samlFlows = samlFlow({ db, publicUrl, secretKey });
  const { recordAttempt, showLinkResult, refuse, complete } = ssoCompletion({
    db,
    publicUrl,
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
    intent: FlowStart,
  ): Promise<URL | "unavailable" | "gone"> => {
    const discovered = await discover(
      provider,
      clientSecretOf(provider, secretKey),
    );
    if (!discovered.ok) {
      await recordAttempt(c, intent, provider.id, "failure", {
        error: discovered.error,
      });
      return "unavailable";
    }
    const redirectUri = callbackUrl(publicUrl, provider.slug);
    const { url, flow } = await authorizationRequest(
      discovered.configuration,
      provider,
      redirectUri,
    );
    const flowId = await recordFlow(db, provider.id, flowLifetimeSeconds);
    if (!flowId) return "gone";
    const cookie: FlowCookie = {
      ...flow,
      slug: provider.slug,
      flowId,
      link:
        intent.kind === "link"
          ? {
              userId: intent.userId,
              sessionHash: sessionHashOf(intent.sessionId),
            }
          : null,
      returnTo: intent.kind === "sign-in" ? intent.returnTo : null,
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
    const { redirect } = c.req.valid("query");
    const provider = enabledWith(await findProvider(db, slug), "oidc");
    if (!provider) return problem(c, "not-found");
    const url = await startFlow(c, provider, {
      kind: "sign-in",
      returnTo: returnPathOf(publicUrl, redirect),
    });
    if (url === "gone") return problem(c, "not-found");
    if (url === "unavailable") return problem(c, "sso-provider-unavailable");
    return c.redirect(url.href, 302);
  });

  app.openapi(linkIdentityRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { slug } = c.req.valid("param");
    const provider = await findProvider(db, slug);
    if (!provider?.enabled) return problem(c, "not-found");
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
    const intent: FlowStart = {
      kind: "link",
      userId: user.id,
      sessionId: auth.sessionId,
    };
    const url =
      provider.protocol === "saml"
        ? await samlFlows.start(c, provider, intent)
        : await startFlow(c, provider, intent);
    if (url === "gone") return problem(c, "not-found");
    if (url === "unavailable") return problem(c, "sso-provider-unavailable");
    return c.json({ authorizationUrl: url.href }, 200);
  });

  app.openapi(ssoCallbackRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const { state } = c.req.valid("query");
    const flow = readFlow(c, slug);
    if (!flow) return problem(c, "sso-flow-missing");
    const caller = c.get("caller");
    const presented =
      caller?.credential.kind === "session"
        ? sessionHashOf(caller.credential.sessionId)
        : null;
    const attempt: SsoAttempt = flow.link
      ? {
          kind: "link",
          slug,
          userId: flow.link.userId,
          session:
            caller?.actor.id === flow.link.userId &&
            presented === flow.link.sessionHash
              ? "held"
              : "changed",
          sessionHash: flow.link.sessionHash,
        }
      : { kind: "sign-in", slug, returnTo: flow.returnTo, replaced: presented };
    const found = await findProvider(db, slug);
    const provider = enabledWith(found, "oidc");
    const refuseAttempt = (reason: SsoDenyReason) =>
      refuse(c, attempt, found?.id ?? null, reason);
    if (state !== flow.state) return refuseAttempt("state-mismatch");
    if (attempt.kind === "link" && attempt.session === "changed") {
      return refuseAttempt("session-changed");
    }
    if (!provider) {
      await discardFlow(db, flow.flowId);
      return refuseAttempt("provider-disabled");
    }
    const providerFailed = async (
      error: string,
      signInProblem: "sso-provider-unavailable" | "sso-failed",
    ) => {
      await recordAttempt(c, attempt, provider.id, "failure", { error });
      return attempt.kind === "link"
        ? showLinkResult(c, slug, "failed")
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
    return complete(
      c,
      attempt,
      bindingOf(provider),
      flow.flowId,
      answer.claims,
    );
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
      const passwordSignIn = await holdPasswordSignIn(tx);
      await lockUserAccount(tx, userId, "change");
      const paths = (await lockSignInPaths(tx, [userId])).get(userId);
      const target = paths?.identities.find((identity) => identity.id === id);
      if (!paths || !target) return "not-found" as const;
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
