import { domainToASCII, domainToUnicode } from "node:url";
import {
  type ClaimMapping,
  ClientSecret,
  type EmailTrust,
  type IdentityProviderPreset,
  type IssuerUrl,
  IssuerUrlInput,
  OidcClientId,
  type OidcScopes,
  type PresetId,
  providerUrlMaxLength,
  type SamlAttributeMapping,
  type SamlEmailTrust,
  SamlMetadataInput,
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

const applicationSlugMaxLength = 100;
const applicationIssuerPath = "/application/o/";
const applicationIssuerSuffix = "/";
const applicationBaseUrlMaxLength =
  providerUrlMaxLength -
  applicationIssuerPath.length -
  applicationSlugMaxLength -
  applicationIssuerSuffix.length;

const fieldKinds = {
  url: IssuerUrlInput,
  applicationBaseUrl: IssuerUrlInput.max(applicationBaseUrlMaxLength),
  slug: z
    .string()
    .trim()
    .max(applicationSlugMaxLength)
    .regex(/^[a-z0-9][a-z0-9_-]*$/, {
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
  text: OidcClientId,
  secret: ClientSecret,
  samlMetadata: SamlMetadataInput,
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

type PresetForm<Name extends string> = {
  id: PresetId;
  label: string;
  notes: string;
  fields: readonly PresetFieldDefinition<Name>[];
};

export type OidcPreset<Name extends string = string> = PresetForm<Name> & {
  protocol: "oidc";
  toConfig(fields: Record<Name, string>): OidcEndpoint;
  defaults: {
    emailTrust: EmailTrust;
    tokenEndpointAuthMethod: TokenEndpointAuthMethod;
    scopes: OidcScopes;
    claims: ClaimMapping;
  };
};

export type SamlPreset<Name extends string = string> = PresetForm<Name> & {
  protocol: "saml";
  toConfig(fields: Record<Name, string>): { metadata: string };
  defaults: {
    emailTrust: SamlEmailTrust;
    attributes: SamlAttributeMapping;
    allowIdpInitiated: boolean;
  };
};

export type Preset = OidcPreset | SamlPreset;

function definePreset<const Name extends string>(
  preset: OidcPreset<Name> | SamlPreset<Name>,
): Preset {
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
    protocol: "oidc",
    label: "Authentik",
    notes:
      "In Authentik, create an OAuth2/OpenID provider with client type Confidential and add the redirect URI shown for this provider, then create an application that uses it. Since Authentik 2025.10 the default email scope mapping sends email_verified as false. With email trust set to claim, people still sign in through linked identities and through JIT provisioning without a domain list, but Resolay neither links existing accounts by email, accepts invites, nor applies a JIT domain list through Authentik. To allow both, add a scope mapping that sends email_verified as true for addresses you have verified, or set email trust to always if you trust every address in Authentik.",
    fields: [
      {
        name: "baseUrl",
        label: "Authentik URL",
        help: "The address Authentik answers on, such as https://auth.example.com.",
        kind: "applicationBaseUrl",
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
      issuer: IssuerUrlInput.parse(
        `${baseUrl.replace(/\/+$/, "")}${applicationIssuerPath}${applicationSlug}${applicationIssuerSuffix}`,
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
    protocol: "oidc",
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
      issuer: IssuerUrlInput.parse(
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
    protocol: "oidc",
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
      issuer: IssuerUrlInput.parse(issuer),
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
  "generic-saml": definePreset({
    id: "generic-saml",
    protocol: "saml",
    label: "SAML",
    notes: [
      "Works with any SAML 2.0 identity provider. Register the ACS URL shown for this provider with the HTTP-POST binding. Use the stored SP entity ID as the audience. It matches the metadata URL until RESOLAY_PUBLIC_URL changes. Import SP metadata from the current Metadata URL. The provider must sign both the response and the assertion. Requests are unsigned, and assertions must be unencrypted.",
      "Use a stable user ID as the NameID and send the email in the mapped email attribute. Resolay uses the NameID to find linked accounts, so a reassigned email address can identify the wrong person.",
      "SAML has no verified-email flag, so email trust starts at never: existing accounts are not linked by email and invites are not matched. Set it to always when the provider is the authority for its addresses.",
      "Sign-in started at the identity provider is on by default, so a dashboard tile signs people in. Nothing ties such a response to the browser that posts it, so a forged link can sign a person in to someone else's account. The safer setting is to turn it off and point the tile at this provider's start URL, <public URL>/api/v1/auth/saml/<slug>/start.",
      `In Okta, create a SAML 2.0 app integration. Use the ACS URL for Single sign-on URL and the stored SP entity ID for Audience URI (SP Entity ID). Set Name ID format to Unspecified and Application username format to Custom, with user.getInternalProperty("id") as the expression. Add attribute statements for email (user.email) and name (user.firstName + " " + user.lastName). Copy the Metadata URL from the app's Sign On tab into this form. To turn sign-in started at Okta off, hide the SAML app's icon under Application visibility on its General tab, and add a Bookmark App whose URL is the start URL, assigned to the same people.`,
    ].join("\n\n"),
    fields: [
      {
        name: "metadata",
        label: "Identity provider metadata",
        help: "The provider's metadata URL, or the metadata XML itself. Resolay fetches a URL when you save and when you refresh the metadata.",
        kind: "samlMetadata",
      },
    ],
    toConfig: ({ metadata }) => ({ metadata }),
    defaults: {
      emailTrust: "never",
      attributes: { email: "email", name: "name", groups: null },
      allowIdpInitiated: true,
    },
  }),
};

function blankAsAbsent(value: unknown): unknown {
  return typeof value === "string" && value.trim() === "" ? undefined : value;
}

export function presetFieldValues(
  preset: Preset,
  fields: Record<string, string>,
):
  | { valid: true; values: Record<string, string> }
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
  return {
    valid: true,
    values: parsed.data.fields as Record<string, string>,
  };
}

export function oidcEndpointOf(
  preset: OidcPreset,
  values: Record<string, string>,
):
  | { valid: true; endpoint: OidcEndpoint }
  | { valid: false; error: z.ZodError } {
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
  const form = {
    id: preset.id,
    label: preset.label,
    fields: preset.fields.map(({ name, label, help, kind, optional }) => ({
      name,
      label,
      help,
      secret: kind === "secret",
      required: !optional,
    })),
    notes: preset.notes,
  };
  return preset.protocol === "saml"
    ? { ...form, protocol: "saml", defaults: preset.defaults }
    : { ...form, protocol: "oidc", defaults: preset.defaults };
}
