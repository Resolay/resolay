import {
  type ClaimMapping,
  type createIdentityProviderRoute,
  type EmailTrust,
  type OidcIdentityProvider,
  type OidcIdentityProviderPreset,
  ProviderSlug,
  ssoCallbackRoute,
  type updateIdentityProviderRoute,
} from "@resolay/schema";
import type { RequestOptions } from "@resolay/sdk";

export type CreateProviderBody = RequestOptions<
  typeof createIdentityProviderRoute
>["body"];
export type UpdateProviderBody = RequestOptions<
  typeof updateIdentityProviderRoute
>["body"];
type ConfigChange = NonNullable<UpdateProviderBody["config"]>;

export type ClaimInputs = Record<keyof ClaimMapping, string>;

export type ProviderSettingsInputs = {
  displayName: string;
  enabled: boolean;
  emailTrust: EmailTrust;
  jit: boolean;
  allowedDomains: string;
  scopes: string;
  claims: ClaimInputs;
};

export type NewProviderInputs = ProviderSettingsInputs & {
  slug: string;
  fields: Readonly<Record<string, string>>;
};

export type ProviderChangeInputs = ProviderSettingsInputs & {
  issuer: string;
  clientId: string;
  newClientSecret: string;
};

export function redirectUriOf(origin: string, slug: string): string | null {
  if (!ProviderSlug.safeParse(slug).success) return null;
  return new URL(ssoCallbackRoute.path.replace("{slug}", slug), origin).href;
}

function entriesOf(text: string, separator: RegExp): string[] {
  return text.split(separator).filter((entry) => entry !== "");
}

function scopesOf(text: string): string[] {
  return entriesOf(text, /\s+/);
}

function claimsOf(claims: ClaimInputs): ClaimMapping {
  return {
    ...claims,
    groups: claims.groups.trim() === "" ? null : claims.groups,
  };
}

function settingsOf(inputs: ProviderSettingsInputs) {
  return {
    displayName: inputs.displayName,
    enabled: inputs.enabled,
    emailTrust: inputs.emailTrust,
    jit: {
      enabled: inputs.jit,
      allowedDomains: entriesOf(inputs.allowedDomains, /[\s,]+/),
    },
  };
}

export function createBodyOf(
  preset: OidcIdentityProviderPreset,
  inputs: NewProviderInputs,
): CreateProviderBody {
  return {
    preset: preset.id,
    slug: inputs.slug,
    ...settingsOf(inputs),
    fields: Object.fromEntries(
      preset.fields.map(({ name }) => [name, inputs.fields[name] ?? ""]),
    ),
    scopes: scopesOf(inputs.scopes),
    claims: claimsOf(inputs.claims),
  };
}

function sameScopes(next: string[], current: readonly string[]): boolean {
  return (
    next.length === current.length &&
    next.every((scope, index) => scope === current[index])
  );
}

function sameClaims(next: ClaimMapping, current: ClaimMapping): boolean {
  return (Object.keys(next) as (keyof ClaimMapping)[]).every(
    (name) => next[name] === current[name],
  );
}

export function updateBodyOf(
  provider: OidcIdentityProvider,
  inputs: ProviderChangeInputs,
): UpdateProviderBody {
  const current = provider.config;
  const scopes = scopesOf(inputs.scopes);
  const claims = claimsOf(inputs.claims);
  const config: ConfigChange = {};
  if (inputs.issuer !== current.issuer) config.issuer = inputs.issuer;
  if (inputs.clientId !== current.clientId) config.clientId = inputs.clientId;
  if (inputs.newClientSecret.trim() !== "") {
    config.clientSecret = inputs.newClientSecret;
  }
  if (!sameScopes(scopes, current.scopes)) config.scopes = scopes;
  if (!sameClaims(claims, current.claims)) config.claims = claims;
  return {
    ...settingsOf(inputs),
    ...(Object.keys(config).length === 0 ? {} : { config }),
  };
}
