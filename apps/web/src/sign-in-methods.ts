import {
  canSignInWithout,
  type IdentityLinkResult,
  type LinkedIdentity,
  type SsoProviderSummary,
  ssoDenyDetail,
} from "@resolay/schema";

export type SignInMethodsInputs = {
  hasPassword: boolean;
  passwordSignIn: boolean;
  breakGlass: boolean;
  identities: readonly LinkedIdentity[];
  enabledProviders: readonly SsoProviderSummary[];
};

export type Unlink = { allowed: true } | { allowed: false; reason: string };

export type SignInMethods = {
  password: { counts: boolean } | null;
  identities: { identity: LinkedIdentity; unlink: Unlink }[];
  linkable: SsoProviderSummary[];
};

export const onlyWayInReason =
  "This is your only way to sign in, so you cannot unlink it.";

export function signInMethodsOf(inputs: SignInMethodsInputs): SignInMethods {
  const { hasPassword, passwordSignIn, identities, enabledProviders } = inputs;
  const linkedSlugs = new Set(
    identities.map((identity) => identity.provider.slug),
  );
  const enabledSlugs = new Set(
    enabledProviders.map((provider) => provider.slug),
  );
  const identitiesAtProviders = identities.map((identity) => ({
    ...identity,
    providerEnabled: enabledSlugs.has(identity.provider.slug),
  }));
  return {
    password: hasPassword ? { counts: passwordSignIn } : null,
    identities: identities.map((identity) => ({
      identity,
      unlink: canSignInWithout(
        { hasPassword, identities: identitiesAtProviders },
        passwordSignIn,
        (other) => other.id === identity.id,
      )
        ? { allowed: true }
        : { allowed: false, reason: onlyWayInReason },
    })),
    linkable: inputs.breakGlass
      ? []
      : enabledProviders.filter((provider) => !linkedSlugs.has(provider.slug)),
  };
}

export type LinkResultNotice = { tone: "success" | "error"; text: string };

export function linkResultNotice(
  result: IdentityLinkResult,
  providerName: string,
): LinkResultNotice {
  switch (result) {
    case "linked":
      return { tone: "success", text: `Linked ${providerName}.` };
    case "failed":
      return {
        tone: "error",
        text: `${providerName} did not finish the sign-in, so nothing was linked. Try again.`,
      };
    default:
      return { tone: "error", text: ssoDenyDetail[result] };
  }
}
