import {
  type ActorId,
  accountSecurityPath,
  type IdentityLinkResult,
  type ProviderSlug,
  type SsoDenyReason,
} from "@resolay/schema";
import type { Context } from "hono";
import { z } from "zod";
import { audit } from "../auth/audit.ts";
import type { SsoFlowId } from "../auth/sso/flows.ts";
import type { ProviderBinding } from "../auth/sso/providers.ts";
import type { SsoClaims } from "../auth/sso/resolve.ts";
import { completeSso, type FlowIntent } from "../auth/sso/sign-in.ts";
import type { AppDependencies } from "./app.ts";
import { type AppEnv, clientInfo, setSignInCookies } from "./caller.ts";
import { problem } from "./problem.ts";

export const ReturnPath = z.string().brand<"ReturnPath">();
export type ReturnPath = z.infer<typeof ReturnPath>;

export function returnPathOf(
  publicUrl: URL,
  value: string | undefined,
): ReturnPath | null {
  if (value === undefined || !/^\/(?![/\\])/.test(value)) return null;
  const target = new URL(value, publicUrl);
  return target.origin === publicUrl.origin ? ReturnPath.parse(value) : null;
}

export type SignInIntent = { kind: "sign-in"; returnTo: ReturnPath | null };

export type SsoAttempt =
  | (SignInIntent & { slug: ProviderSlug; replaced: string | null })
  | {
      kind: "link";
      slug: ProviderSlug;
      userId: ActorId;
      session: "held" | "changed";
      sessionHash: string;
    };

export function ssoCompletion({
  db,
  publicUrl,
}: Pick<AppDependencies, "db" | "publicUrl">) {
  const appUrl = (path: string, query: Record<string, string> = {}) => {
    const url = new URL(path, publicUrl);
    url.search = new URLSearchParams(query).toString();
    return url.href;
  };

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

  const showLinkResult = (
    c: Context<AppEnv>,
    slug: ProviderSlug,
    result: IdentityLinkResult,
  ) => c.redirect(appUrl(accountSecurityPath, { link: slug, result }), 302);

  const showRefusal = (
    c: Context<AppEnv>,
    attempt: SsoAttempt,
    reason: SsoDenyReason,
  ) =>
    attempt.kind === "link" && attempt.session === "held"
      ? showLinkResult(c, attempt.slug, reason)
      : c.redirect(appUrl("/sign-in", { denied: reason }), 302);

  const refuse = async (
    c: Context<AppEnv>,
    attempt: SsoAttempt,
    providerId: string | null,
    reason: SsoDenyReason,
    detail: Record<string, unknown> = {},
  ) => {
    await recordAttempt(c, attempt, providerId, "denied", {
      reason,
      ...detail,
    });
    return showRefusal(c, attempt, reason);
  };

  const complete = async (
    c: Context<AppEnv>,
    attempt: SsoAttempt,
    provider: ProviderBinding,
    flowId: SsoFlowId | null,
    claims: SsoClaims,
  ) => {
    const result = await completeSso(db, {
      provider,
      flowId,
      claims,
      intent: attempt,
      client: clientInfo(c),
    });
    switch (result.outcome) {
      case "flow-used":
        return problem(c, "sso-flow-missing");
      case "provider-changed":
        if (flowId === null) {
          return showRefusal(c, attempt, "response-refused");
        }
        return problem(c, "sso-flow-missing", {
          detail:
            "The identity provider's issuer changed after this sign-in or link started. Start again.",
        });
      case "denied":
        return showRefusal(c, attempt, result.reason);
      case "linked":
        return showLinkResult(c, attempt.slug, "linked");
      case "signed-in":
        setSignInCookies(c, result.session, publicUrl);
        return c.redirect(
          attempt.kind === "sign-in" && attempt.returnTo !== null
            ? new URL(attempt.returnTo, publicUrl).href
            : appUrl("/"),
          302,
        );
    }
  };

  return { recordAttempt, showLinkResult, refuse, complete };
}
