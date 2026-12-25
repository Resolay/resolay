import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ActorId,
  Email,
  ProviderSlug,
  samlAcsRoute,
  samlFlowCookieName,
  samlLinkCookieName,
  samlLinkRoute,
  samlMetadataMediaType,
  samlMetadataRoute,
  samlStartRoute,
} from "@resolay/schema";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { sessionHashOf, sessionIsHeldBy } from "../../auth/sessions.ts";
import { recordFlow, SsoFlowId } from "../../auth/sso/flows.ts";
import {
  bindingOf,
  enabledWith,
  findProvider,
  ProviderBinding,
  type SamlProvider,
  samlAcsUrl,
} from "../../auth/sso/providers.ts";
import {
  authnRequest,
  claimsOfResponse,
  samlFlowLifetimeSeconds,
  serviceProviderMetadata,
} from "../../auth/sso/saml.ts";
import { open, type SecretKey, seal } from "../../secret-box.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, sessionHashOfCaller } from "../caller.ts";
import { problem } from "../problem.ts";
import {
  ReturnPath,
  returnPathOf,
  type SignInIntent,
  type SsoAttempt,
  ssoCompletion,
} from "../sso-completion.ts";

export const SessionLink = z.object({
  userId: ActorId,
  sessionHash: z.string(),
});

const SamlFlowCookie = z.object({
  requestId: z.string(),
  slug: ProviderSlug,
  link: SessionLink.nullable(),
  returnTo: ReturnPath.nullable().default(null),
  replaced: z.string().nullable().default(null),
  expiresAt: z.number(),
});
type SamlFlowCookie = z.infer<typeof SamlFlowCookie>;

export type FlowStart =
  | SignInIntent
  | { kind: "link"; userId: ActorId; sessionId: string };

const linkHandoffSeconds = 60;

const SamlLinkHandoff = z.object({
  slug: ProviderSlug,
  flowId: SsoFlowId,
  provider: ProviderBinding,
  link: SessionLink,
  claims: z.object({
    subject: z.string(),
    email: Email.nullable(),
    emailVerified: z.boolean(),
    name: z.string().nullable(),
    username: z.string().nullable(),
    groups: z.array(z.string()),
  }),
  expiresAt: z.number(),
});
type SamlLinkHandoff = z.infer<typeof SamlLinkHandoff>;

function openSealed<Schema extends z.ZodType>(
  schema: Schema,
  key: SecretKey,
  sealed: string | undefined,
): z.infer<Schema> | null {
  if (sealed === undefined) return null;
  try {
    const plaintext = open(key, Buffer.from(sealed, "base64url"));
    const parsed = schema.safeParse(JSON.parse(plaintext));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function samlFlow({
  db,
  publicUrl,
  secretKey,
}: Pick<AppDependencies, "db" | "publicUrl" | "secretKey">) {
  const cookieScope = (slug: ProviderSlug) =>
    ({
      httpOnly: true,
      secure: true,
      sameSite: "None",
      path: samlAcsUrl(publicUrl, slug).pathname,
    }) as const;

  const start = async (
    c: Context<AppEnv>,
    provider: SamlProvider,
    intent: FlowStart,
  ): Promise<URL> => {
    const { url, requestId } = await authnRequest(db, provider, publicUrl);
    const cookie: SamlFlowCookie = {
      requestId,
      slug: provider.slug,
      link:
        intent.kind === "link"
          ? {
              userId: intent.userId,
              sessionHash: sessionHashOf(intent.sessionId),
            }
          : null,
      returnTo: intent.kind === "sign-in" ? intent.returnTo : null,
      replaced: intent.kind === "sign-in" ? sessionHashOfCaller(c) : null,
      expiresAt: Date.now() + samlFlowLifetimeSeconds * 1000,
    };
    setCookie(
      c,
      samlFlowCookieName,
      seal(secretKey, JSON.stringify(cookie)).toString("base64url"),
      { ...cookieScope(provider.slug), maxAge: samlFlowLifetimeSeconds },
    );
    return url;
  };

  const take = (
    c: Context<AppEnv>,
    slug: ProviderSlug,
  ): SamlFlowCookie | null => {
    const flow = openSealed(
      SamlFlowCookie,
      secretKey,
      getCookie(c, samlFlowCookieName),
    );
    deleteCookie(c, samlFlowCookieName, cookieScope(slug));
    return flow && flow.slug === slug && flow.expiresAt > Date.now()
      ? flow
      : null;
  };

  return { start, take };
}

export function registerSamlRoutes(
  app: OpenAPIHono<AppEnv>,
  dependencies: AppDependencies,
): void {
  const { db, publicUrl, secretKey } = dependencies;
  const flows = samlFlow(dependencies);
  const { refuse, complete } = ssoCompletion(dependencies);
  const linkUrl = (slug: ProviderSlug) =>
    new URL(samlLinkRoute.path.replace("{slug}", slug), publicUrl);
  const linkCookieScope = (slug: ProviderSlug) =>
    ({
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: linkUrl(slug).pathname,
    }) as const;

  app.openapi(samlStartRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const { redirect } = c.req.valid("query");
    const provider = enabledWith(await findProvider(db, slug), "saml");
    if (!provider) return problem(c, "not-found");
    const url = await flows.start(c, provider, {
      kind: "sign-in",
      returnTo: returnPathOf(publicUrl, redirect),
    });
    return c.redirect(url.href, 302);
  });

  app.openapi(samlAcsRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const { SAMLResponse } = c.req.valid("form");
    const flow = flows.take(c, slug);
    const signIn: SsoAttempt = {
      kind: "sign-in",
      slug,
      returnTo: null,
      replaced: null,
    };
    const started: SsoAttempt = flow?.link
      ? {
          kind: "link",
          slug,
          userId: flow.link.userId,
          sessionHash: flow.link.sessionHash,
          session: (await sessionIsHeldBy(
            db,
            flow.link.sessionHash,
            flow.link.userId,
          ))
            ? "held"
            : "changed",
        }
      : signIn;
    const found = await findProvider(db, slug);
    const provider = enabledWith(found, "saml");
    if (!provider) {
      return refuse(c, started, found?.id ?? null, "provider-disabled");
    }
    const answer = await claimsOfResponse(
      db,
      provider,
      publicUrl,
      SAMLResponse,
    );
    if (!answer.ok) {
      return refuse(c, started, provider.id, answer.reason, {
        error: answer.error,
      });
    }
    if (answer.inResponseTo === null) {
      return complete(c, signIn, bindingOf(provider), null, answer.claims);
    }
    if (flow?.requestId !== answer.inResponseTo) {
      return refuse(c, started, provider.id, "state-mismatch");
    }
    if (!flow.link || started.kind !== "link") {
      return complete(
        c,
        { ...signIn, returnTo: flow.returnTo, replaced: flow.replaced },
        bindingOf(provider),
        null,
        answer.claims,
      );
    }
    if (started.session === "changed") {
      return refuse(c, started, provider.id, "session-changed");
    }
    const flowId = await recordFlow(db, provider.id, linkHandoffSeconds);
    if (!flowId) return refuse(c, started, null, "provider-disabled");
    const handoff: SamlLinkHandoff = {
      slug,
      flowId,
      provider: bindingOf(provider),
      link: flow.link,
      claims: answer.claims,
      expiresAt: Date.now() + linkHandoffSeconds * 1000,
    };
    setCookie(
      c,
      samlLinkCookieName,
      seal(secretKey, JSON.stringify(handoff)).toString("base64url"),
      { ...linkCookieScope(slug), maxAge: linkHandoffSeconds },
    );
    return c.redirect(linkUrl(slug).href, 302);
  });

  app.openapi(samlLinkRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const handoff = openSealed(
      SamlLinkHandoff,
      secretKey,
      getCookie(c, samlLinkCookieName),
    );
    deleteCookie(c, samlLinkCookieName, linkCookieScope(slug));
    if (!handoff || handoff.slug !== slug || handoff.expiresAt <= Date.now()) {
      return problem(c, "sso-flow-missing");
    }
    const caller = c.get("caller");
    const sameSession =
      caller?.credential.kind === "session" &&
      caller.actor.id === handoff.link.userId &&
      sessionHashOf(caller.credential.sessionId) === handoff.link.sessionHash;
    const attempt: SsoAttempt = {
      kind: "link",
      slug,
      userId: handoff.link.userId,
      session: sameSession ? "held" : "changed",
      sessionHash: handoff.link.sessionHash,
    };
    if (!sameSession) {
      return refuse(c, attempt, handoff.provider.id, "session-changed");
    }
    return complete(
      c,
      attempt,
      handoff.provider,
      handoff.flowId,
      handoff.claims,
    );
  });

  app.openapi(samlMetadataRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const provider = await findProvider(db, slug);
    if (provider?.protocol !== "saml") return problem(c, "not-found");
    return c.body(serviceProviderMetadata(provider, publicUrl), 200, {
      "content-type": samlMetadataMediaType,
    });
  });
}
