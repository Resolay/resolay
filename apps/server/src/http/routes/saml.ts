import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ActorId,
  ProviderSlug,
  samlAcsRoute,
  samlFlowCookieName,
  samlMetadataMediaType,
  samlMetadataRoute,
  samlStartRoute,
} from "@resolay/schema";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { sessionHashOf, sessionIsHeldBy } from "../../auth/sessions.ts";
import {
  enabledWith,
  findProvider,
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
import type { AppEnv } from "../caller.ts";
import { problem } from "../problem.ts";
import { type SsoAttempt, ssoCompletion } from "../sso-completion.ts";

const acsBodyMaxBytes = 256 * 1024;

const SamlFlowCookie = z.object({
  requestId: z.string(),
  slug: ProviderSlug,
  link: z.object({ userId: ActorId, sessionHash: z.string() }).nullable(),
  expiresAt: z.number(),
});
type SamlFlowCookie = z.infer<typeof SamlFlowCookie>;

export type SamlFlowStart =
  | { kind: "sign-in" }
  | { kind: "link"; userId: ActorId; sessionId: string };

function openFlowCookie(
  key: SecretKey,
  sealed: string | undefined,
): SamlFlowCookie | null {
  if (sealed === undefined) return null;
  try {
    const plaintext = open(key, Buffer.from(sealed, "base64url"));
    const parsed = SamlFlowCookie.safeParse(JSON.parse(plaintext));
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
    intent: SamlFlowStart,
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
    const flow = openFlowCookie(secretKey, getCookie(c, samlFlowCookieName));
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
  const { db, publicUrl } = dependencies;
  const flows = samlFlow(dependencies);
  const { refuse, complete } = ssoCompletion(dependencies);

  app.openapi(samlStartRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const provider = enabledWith(await findProvider(db, slug), "saml");
    if (!provider) return problem(c, "not-found");
    const url = await flows.start(c, provider, { kind: "sign-in" });
    return c.redirect(url.href, 302);
  });

  app.use(
    samlAcsRoute.getRoutingPath(),
    bodyLimit({
      maxSize: acsBodyMaxBytes,
      onError: (c) =>
        problem(c, "validation", {
          errors: [
            {
              in: "body",
              pointer: "",
              detail: `The body is larger than ${acsBodyMaxBytes / 1024} KB.`,
            },
          ],
        }),
    }),
  );

  app.openapi(samlAcsRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const { SAMLResponse } = c.req.valid("form");
    const flow = flows.take(c, slug);
    const signIn: SsoAttempt = { kind: "sign-in", slug };
    const started: SsoAttempt = flow?.link
      ? {
          kind: "link",
          slug,
          userId: flow.link.userId,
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
      return complete(c, signIn, provider, answer.claims);
    }
    if (flow?.requestId !== answer.inResponseTo) {
      return refuse(c, started, provider.id, "state-mismatch");
    }
    if (started.kind === "link" && started.session === "changed") {
      return refuse(c, started, provider.id, "session-changed");
    }
    return complete(c, started, provider, answer.claims);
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
