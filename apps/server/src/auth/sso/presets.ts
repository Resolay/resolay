import { domainToASCII, domainToUnicode } from "node:url";
import {
  type ClaimMapping,
  ClientSecret,
  type EmailTrust,
  type IdentityProviderPreset,
  IssuerUrl,
  type OidcScopes,
  type PresetId,
  type TokenEndpointAuthMethod,
} from "@resolay/schema";
import { z } from "zod";

const hostnameError =
  "Use a hostname such as sso.example.com, or its https URL, with no path and no port.";

function isUrlHostname(hostname: string): boolean {
  const unicode = domainToUnicode(hostname);
  return (
    URL.canParse(`https://${hostname}`) &&
    new URL(`https://${hostname}`).hostname === hostname &&
    unicode !== "" &&
    !unicode.split(".").some((label) => label.startsWith("xn--")) &&
    domainToASCII(unicode) === hostname
  );
}

const fieldKinds = {
  url: IssuerUrl,
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]{0,99}$/, {
      error: "Use lowercase letters, digits, hyphens, or underscores.",
    }),
  hostname: z
    .string()
    .trim()
    .toLowerCase()
    .transform((value) => value.replace(/^https:\/\//, "").replace(/\/$/, ""))
    .pipe(
      z
        .string()
        .max(253)
        .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, {
          error: hostnameError,
          abort: true,
        })
        .refine(isUrlHostname, { error: hostnameError }),
    ),
  identifier: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{1,100}$/, {
      error: "Use up to 100 letters and digits.",
    }),
  text: z.string().trim().min(1).max(500),
  secret: ClientSecret,
} as const;

type FieldKind = keyof typeof fieldKinds;

type PresetFieldDefinition<Name extends string> = {
  name: Name;
  label: string;
  help: string;
  kind: FieldKind;
  optional?: true;
};

export type OidcEndpoint = {
  issuer: IssuerUrl;
  clientId: string;
  clientSecret: string;
};

export type Preset<Name extends string = string> = {
  id: PresetId;
  label: string;
  notes: string;
  fields: readonly PresetFieldDefinition<Name>[];
  toConfig(fields: Record<Name, string>): OidcEndpoint;
  defaults: {
    emailTrust: EmailTrust;
    tokenEndpointAuthMethod: TokenEndpointAuthMethod;
    scopes: OidcScopes;
    claims: ClaimMapping;
  };
};

function definePreset<const Name extends string>(preset: Preset<Name>): Preset {
  return preset;
}

const standardScopes: OidcScopes = ["openid", "email", "profile"];

const standardClaims: ClaimMapping = {
  email: "email",
  emailVerified: "email_verified",
  name: "name",
  username: "preferred_username",
  groups: null,
};

const clientFields = [
  {
    name: "clientId",
    label: "Client ID",
    help: "The client ID the provider issued for Resolay.",
    kind: "text",
  },
  {
    name: "clientSecret",
    label: "Client secret",
    help: "Stored encrypted. Resolay never shows it again.",
    kind: "secret",
  },
] as const;

export const presets: Record<PresetId, Preset> = {
  "authentik-oidc": definePreset({
    id: "authentik-oidc",
    label: "Authentik",
    notes:
      "In Authentik, create an OAuth2/OpenID provider with client type Confidential and add the redirect URI shown for this provider, then create an application that uses it. Since Authentik 2025.10 the default email scope mapping sends email_verified as false. With email trust set to claim, people still sign in through linked identities and through JIT provisioning without a domain list, but Resolay neither links existing accounts by email, accepts invites, nor applies a JIT domain list through Authentik. To allow both, add a scope mapping that sends email_verified as true for addresses you have verified, or set email trust to always if you trust every address in Authentik.",
    fields: [
      {
        name: "baseUrl",
        label: "Authentik URL",
        help: "The address Authentik answers on, such as https://auth.example.com.",
        kind: "url",
      },
      {
        name: "applicationSlug",
        label: "Application slug",
        help: "The slug of the Authentik application that uses the provider.",
        kind: "slug",
      },
      ...clientFields,
    ],
    toConfig: ({ baseUrl, applicationSlug, clientId, clientSecret }) => ({
      issuer: IssuerUrl.parse(
        `${baseUrl.replace(/\/+$/, "")}/application/o/${applicationSlug}/`,
      ),
      clientId,
      clientSecret,
    }),
    defaults: {
      emailTrust: "claim",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: standardScopes,
      claims: standardClaims,
    },
  }),
  "okta-oidc": definePreset({
    id: "okta-oidc",
    label: "Okta",
    notes:
      "In Okta, create an app integration with the sign-in method OIDC - OpenID Connect and the application type Web Application, and add the redirect URI shown for this provider under Sign-in redirect URIs. Leave the authorization server ID blank to use the org authorization server, which every Okta org has. A custom authorization server, including the one named default, needs Okta's API Access Management product. Email trust starts at never, because Okta advises against relying on email_verified to prove that a person owns an address. With never, people sign in through linked identities and through JIT provisioning without a domain list, and Resolay neither links existing accounts by email, accepts invites, nor applies a JIT domain list through Okta. Set email trust to always if Okta is the authority for every address it sends.",
    fields: [
      {
        name: "domain",
        label: "Okta domain",
        help: "The hostname of your Okta org, such as example.okta.com, or your custom domain.",
        kind: "hostname",
      },
      {
        name: "authorizationServerId",
        label: "Authorization server ID",
        help: "Leave blank for the org authorization server. For a custom authorization server, enter its ID, such as default.",
        kind: "identifier",
        optional: true,
      },
      ...clientFields,
    ],
    toConfig: ({ domain, authorizationServerId, clientId, clientSecret }) => ({
      issuer: IssuerUrl.parse(
        authorizationServerId === ""
          ? `https://${domain}`
          : `https://${domain}/oauth2/${authorizationServerId}`,
      ),
      clientId,
      clientSecret,
    }),
    defaults: {
      emailTrust: "never",
      tokenEndpointAuthMethod: "client_secret_basic",
      scopes: standardScopes,
      claims: standardClaims,
    },
  }),
  "generic-oidc": definePreset({
    id: "generic-oidc",
    label: "OpenID Connect",
    notes:
      "Works with any OpenID Connect provider that supports the authorization code flow with PKCE and a client secret. Register the redirect URI shown for this provider. If the provider names its claims differently, change the claim mapping.",
    fields: [
      {
        name: "issuer",
        label: "Issuer URL",
        help: "The issuer identifier. Resolay reads its discovery document at <issuer>/.well-known/openid-configuration.",
        kind: "url",
      },
      ...clientFields,
    ],
    toConfig: ({ issuer, clientId, clientSecret }) => ({
      issuer: IssuerUrl.parse(issuer),
      clientId,
      clientSecret,
    }),
    defaults: {
      emailTrust: "claim",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: standardScopes,
      claims: standardClaims,
    },
  }),
};

function blankAsAbsent(value: unknown): unknown {
  return typeof value === "string" && value.trim() === "" ? undefined : value;
}

export function endpointFromFields(
  preset: Preset,
  fields: Record<string, string>,
):
  | { valid: true; endpoint: OidcEndpoint }
  | { valid: false; error: z.ZodError } {
  const shape = Object.fromEntries(
    preset.fields.map((field) => [
      field.name,
      field.optional
        ? z
            .preprocess(blankAsAbsent, fieldKinds[field.kind].optional())
            .transform((value) => value ?? "")
        : fieldKinds[field.kind],
    ]),
  );
  const parsed = z
    .object({ fields: z.strictObject(shape) })
    .safeParse({ fields });
  if (!parsed.success) return { valid: false, error: parsed.error };
  const values = parsed.data.fields as Record<string, string>;
  try {
    return { valid: true, endpoint: preset.toConfig(values) };
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    return {
      valid: false,
      error: new z.ZodError(
        error.issues.map((issue) => ({ ...issue, path: ["fields"] })),
      ),
    };
  }
}

export function toPresetDefinition(preset: Preset): IdentityProviderPreset {
  return {
    id: preset.id,
    protocol: "oidc",
    label: preset.label,
    fields: preset.fields.map(({ name, label, help, kind, optional }) => ({
      name,
      label,
      help,
      secret: kind === "secret",
      required: !optional,
    })),
    defaults: preset.defaults,
    notes: preset.notes,
  };
}
