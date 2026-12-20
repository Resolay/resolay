import { z } from "@hono/zod-openapi";
import { DisplayName, Email } from "./actors.ts";

export const IdentityProviderId = z
  .uuid()
  .brand<"IdentityProviderId">()
  .openapi("IdentityProviderId");
export type IdentityProviderId = z.infer<typeof IdentityProviderId>;

export const ProviderSlug = z
  .string()
  .max(63)
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, {
    error:
      "Use 1 to 63 lowercase letters, digits, or hyphens, starting with a letter or digit.",
  })
  .brand<"ProviderSlug">()
  .openapi("ProviderSlug", { example: "authentik" });
export type ProviderSlug = z.infer<typeof ProviderSlug>;

const loopbackHostname = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

export function isLoopbackHostname(hostname: string): boolean {
  return loopbackHostname.test(hostname);
}

export const IssuerUrl = z
  .url({ protocol: /^https?$/, abort: true })
  .refine(
    (value) => {
      const url = new URL(value);
      return url.protocol === "https:" || isLoopbackHostname(url.hostname);
    },
    { error: "Use https. Plain http works only for localhost and 127.0.0.1." },
  )
  .refine(
    (value) => {
      const url = new URL(value);
      return !url.search && !url.hash && !url.username && !url.password;
    },
    { error: "Remove the query, fragment, and credentials from the URL." },
  )
  .brand<"IssuerUrl">()
  .openapi("IssuerUrl", {
    type: "string",
    format: "uri",
    example: "https://auth.example.com/application/o/resolay/",
  });
export type IssuerUrl = z.infer<typeof IssuerUrl>;

export const providerUrlMaxLength = 2048;
export const IssuerUrlInput = IssuerUrl.max(providerUrlMaxLength).openapi(
  "IssuerUrlInput",
  { maxLength: providerUrlMaxLength },
);
export const OidcClientId = z.string().trim().min(1).max(500);

export const PresetId = z
  .enum(["authentik-oidc", "okta-oidc", "generic-oidc", "generic-saml"])
  .openapi("IdentityProviderPresetId");
export type PresetId = z.infer<typeof PresetId>;

export const EmailTrust = z
  .enum(["claim", "always", "never"])
  .openapi("EmailTrust", {
    description:
      "`claim` trusts an email when the mapped verified-email claim is true, `always` trusts every email this provider sends, and `never` trusts none.",
  });
export type EmailTrust = z.infer<typeof EmailTrust>;

export const TokenEndpointAuthMethod = z
  .enum(["client_secret_basic", "client_secret_post"])
  .openapi("TokenEndpointAuthMethod", {
    description:
      "How Resolay sends the client secret to the token endpoint. `client_secret_basic` uses HTTP Basic and `client_secret_post` sends it in the request body.",
  });
export type TokenEndpointAuthMethod = z.infer<typeof TokenEndpointAuthMethod>;

const ClaimName = z.string().trim().min(1).max(100);

export const ClaimMapping = z
  .object({
    email: ClaimName,
    emailVerified: ClaimName,
    name: ClaimName,
    username: ClaimName,
    groups: ClaimName.nullable(),
  })
  .openapi("ClaimMapping");
export type ClaimMapping = z.infer<typeof ClaimMapping>;

const OidcScope = z.string().regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/);
const oidcScopes = (scope: typeof OidcScope) =>
  z
    .array(scope)
    .min(1)
    .max(20)
    .refine((scopes) => scopes.includes("openid"), {
      error: "Include the openid scope.",
    });

export const OidcScopes = oidcScopes(OidcScope).openapi("OidcScopes", {
  example: ["openid", "email", "profile"],
});
export const OidcScopesInput = oidcScopes(OidcScope.max(256)).openapi(
  "OidcScopesInput",
  { example: ["openid", "email", "profile"] },
);
export type OidcScopes = z.infer<typeof OidcScopes>;

export const EmailDomain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, {
    error: "Use a domain such as example.com.",
  });

const jitProvisioning = (domain: typeof EmailDomain) =>
  z.object({
    enabled: z.boolean(),
    allowedDomains: z.array(domain).max(100).openapi({
      description:
        "Email domains that may create accounts. A listed domain admits only a trusted email. Empty admits every email, trusted or not.",
    }),
  });

const jitDescription =
  "Create a member account on first sign-in for a person with no account and no invite.";

export const JitProvisioning = jitProvisioning(EmailDomain).openapi(
  "JitProvisioning",
  { description: jitDescription },
);
export type JitProvisioning = z.infer<typeof JitProvisioning>;

export const JitProvisioningInput = jitProvisioning(
  EmailDomain.max(253),
).openapi("JitProvisioningInput", { description: jitDescription });

export const OidcSettings = z
  .object({
    issuer: IssuerUrl,
    clientId: OidcClientId,
    scopes: OidcScopes,
    claims: ClaimMapping,
    tokenEndpointAuthMethod: TokenEndpointAuthMethod,
  })
  .openapi("OidcSettings");
export type OidcSettings = z.infer<typeof OidcSettings>;

export const ClientSecret = z.string().min(1).max(2000);

export const SsoProtocol = z.enum(["oidc", "saml"]).openapi("SsoProtocol");
export type SsoProtocol = z.infer<typeof SsoProtocol>;

export const samlMetadataMaxBytes = 256 * 1024;

export const SamlMetadataUrl = z
  .url({ protocol: /^https?$/, abort: true })
  .refine(
    (value) => {
      const url = new URL(value);
      return url.protocol === "https:" || isLoopbackHostname(url.hostname);
    },
    { error: "Use https. Plain http works only for localhost and 127.0.0.1." },
  )
  .refine(
    (value) => {
      const url = new URL(value);
      return !url.hash && !url.username && !url.password;
    },
    { error: "Remove the fragment and credentials from the URL." },
  )
  .brand<"SamlMetadataUrl">()
  .openapi("SamlMetadataUrl", {
    type: "string",
    format: "uri",
    example: "https://auth.example.com/saml/metadata",
  });
export type SamlMetadataUrl = z.infer<typeof SamlMetadataUrl>;

export const SamlMetadataInput = z
  .string()
  .trim()
  .min(1)
  .max(samlMetadataMaxBytes)
  .refine(
    (value) => value.startsWith("<") || value.length <= providerUrlMaxLength,
    {
      error: `Use at most ${providerUrlMaxLength} characters for the metadata URL.`,
    },
  )
  .openapi({
    description: `The identity provider's metadata: its URL (up to ${providerUrlMaxLength} characters), or the metadata XML itself. A value that starts with \`<\` is read as XML.`,
  });

export const SamlMetadataSource = z
  .union([z.object({ url: SamlMetadataUrl }), z.object({ xml: z.string() })])
  .openapi("SamlMetadataSource", {
    description:
      "Where the identity provider's metadata came from: a URL that Resolay fetches when the provider is saved or refreshed, or the pasted XML.",
  });
export type SamlMetadataSource = z.infer<typeof SamlMetadataSource>;

export const SamlAttributeMapping = z
  .object({
    email: ClaimName,
    name: ClaimName,
    groups: ClaimName.nullable(),
  })
  .openapi("SamlAttributeMapping", {
    description:
      "Names of the assertion attributes that carry the person's email and display name.",
  });
export type SamlAttributeMapping = z.infer<typeof SamlAttributeMapping>;

export const SamlEmailTrust = EmailTrust.exclude(["claim"]);
export type SamlEmailTrust = z.infer<typeof SamlEmailTrust>;

export const SamlSigningCertificate = z.string().max(16 * 1024, {
  error:
    "Each signing certificate may contain at most 16,384 base64 characters.",
});

export const SamlIdpMetadata = z.object({
  idpEntityId: z.string().max(providerUrlMaxLength, {
    error: `The metadata's entity ID may contain at most ${providerUrlMaxLength} characters.`,
  }),
  idpCerts: z.array(SamlSigningCertificate).max(8, {
    error: "The metadata may supply at most eight signing certificates.",
  }),
  idpSsoUrl: z.url().max(providerUrlMaxLength, {
    error: `The metadata's single sign-on URL may contain at most ${providerUrlMaxLength} characters.`,
  }),
});

export const SamlSettings = z
  .object({
    idpMetadata: SamlMetadataSource,
    spEntityId: z.url(),
    attributes: SamlAttributeMapping,
    allowIdpInitiated: z.boolean().openapi({
      description:
        "Accept a response that answers no request, as sent when a person starts from the identity provider. Nothing ties such a response to the browser that posts it.",
    }),
    idpEntityId: z.string(),
    idpCerts: z.array(z.string()).openapi({
      description:
        "The identity provider's signing certificates, base64 DER, read from its metadata.",
    }),
    idpSsoUrl: z.url(),
  })
  .openapi("SamlSettings");
export type SamlSettings = z.infer<typeof SamlSettings>;

const providerBase = {
  id: IdentityProviderId,
  slug: ProviderSlug,
  displayName: z.string(),
  enabled: z.boolean(),
  preset: PresetId,
  emailTrust: EmailTrust,
  jit: JitProvisioning,
};

export const OidcIdentityProvider = z
  .object({
    ...providerBase,
    protocol: z.literal("oidc"),
    config: OidcSettings,
    redirectUri: z.url().openapi({
      description: "Register this URL as the redirect URI at the provider.",
    }),
  })
  .openapi("OidcIdentityProvider");
export type OidcIdentityProvider = z.infer<typeof OidcIdentityProvider>;

export const SamlIdentityProvider = z
  .object({
    ...providerBase,
    protocol: z.literal("saml"),
    config: SamlSettings,
    acsUrl: z.url().openapi({
      description:
        "Register this URL at the identity provider as the assertion consumer service, with the HTTP-POST binding.",
    }),
    metadataUrl: z.url().openapi({
      description:
        "Serves the service provider metadata. Register the stored config.spEntityId as the entity ID and audience at the identity provider. It equals this URL until RESOLAY_PUBLIC_URL changes.",
    }),
  })
  .openapi("SamlIdentityProvider");
export type SamlIdentityProvider = z.infer<typeof SamlIdentityProvider>;

export const IdentityProvider = z
  .discriminatedUnion("protocol", [OidcIdentityProvider, SamlIdentityProvider])
  .openapi("IdentityProvider");
export type IdentityProvider = z.infer<typeof IdentityProvider>;

export const CreateIdentityProvider = z
  .object({
    preset: PresetId,
    slug: ProviderSlug,
    displayName: DisplayName,
    enabled: z.boolean().default(true),
    fields: z
      .record(z.string().max(100), z.string().max(samlMetadataMaxBytes))
      .openapi({
        description:
          "Values for the preset's fields, keyed by field name. See `GET /api/v1/admin/identity-provider-presets`.",
      }),
    emailTrust: EmailTrust.optional().openapi({
      description: "Defaults to the preset's choice.",
    }),
    tokenEndpointAuthMethod: TokenEndpointAuthMethod.optional().openapi({
      description: "Defaults to the preset's choice.",
    }),
    jit: JitProvisioningInput.default({ enabled: false, allowedDomains: [] }),
    scopes: OidcScopesInput.optional().openapi({
      description: "For an OpenID Connect preset only.",
    }),
    claims: ClaimMapping.partial().optional().openapi({
      description: "For an OpenID Connect preset only.",
    }),
    attributes: SamlAttributeMapping.partial().optional().openapi({
      description: "For a SAML preset only.",
    }),
    allowIdpInitiated: z.boolean().optional().openapi({
      description: "For a SAML preset only. Defaults to true.",
    }),
    passwordSignIn: z.boolean().optional().openapi({
      description:
        "Turns password sign-in on or off together with adding the provider. Turning it off needs an enabled provider, which may be this one. Omit it to keep the current setting.",
    }),
  })
  .openapi("CreateIdentityProvider");
export type CreateIdentityProvider = z.infer<typeof CreateIdentityProvider>;

export const UpdateIdentityProvider = z
  .object({
    displayName: DisplayName,
    enabled: z.boolean(),
    emailTrust: EmailTrust,
    jit: JitProvisioningInput,
    config: z
      .object({
        issuer: IssuerUrlInput,
        clientId: OidcClientId,
        clientSecret: ClientSecret,
        scopes: OidcScopesInput,
        claims: ClaimMapping.partial(),
        tokenEndpointAuthMethod: TokenEndpointAuthMethod,
        metadata: SamlMetadataInput,
        attributes: SamlAttributeMapping.partial(),
        allowIdpInitiated: z.boolean(),
      })
      .partial()
      .openapi({
        description:
          "`issuer`, `clientId`, `clientSecret`, `scopes`, `claims`, and `tokenEndpointAuthMethod` belong to an OpenID Connect provider. `metadata`, `attributes`, and `allowIdpInitiated` belong to a SAML provider. A field of the other protocol is refused.",
      }),
  })
  .partial()
  .openapi("UpdateIdentityProvider");
export type UpdateIdentityProvider = z.infer<typeof UpdateIdentityProvider>;

export const PresetField = z
  .object({
    name: z.string(),
    label: z.string(),
    help: z.string(),
    secret: z.boolean(),
    required: z.boolean().openapi({
      description: "A field that is not required may be left blank.",
    }),
  })
  .openapi("IdentityProviderPresetField");
export type PresetField = z.infer<typeof PresetField>;

const presetBase = {
  id: PresetId,
  label: z.string(),
  fields: z.array(PresetField),
  notes: z.string(),
};

export const IdentityProviderPreset = z
  .discriminatedUnion("protocol", [
    z
      .object({
        ...presetBase,
        protocol: z.literal("oidc"),
        defaults: z.object({
          emailTrust: EmailTrust,
          tokenEndpointAuthMethod: TokenEndpointAuthMethod,
          scopes: OidcScopes,
          claims: ClaimMapping,
        }),
      })
      .openapi("OidcIdentityProviderPreset"),
    z
      .object({
        ...presetBase,
        protocol: z.literal("saml"),
        defaults: z.object({
          emailTrust: SamlEmailTrust,
          attributes: SamlAttributeMapping,
          allowIdpInitiated: z.boolean(),
        }),
      })
      .openapi("SamlIdentityProviderPreset"),
  ])
  .openapi("IdentityProviderPreset");
export type IdentityProviderPreset = z.infer<typeof IdentityProviderPreset>;
export type OidcIdentityProviderPreset = Extract<
  IdentityProviderPreset,
  { protocol: "oidc" }
>;

export const IdentityProviderPresetList = z
  .object({ data: z.array(IdentityProviderPreset) })
  .openapi("IdentityProviderPresetList");

export const SsoProviderSummary = z
  .object({
    slug: ProviderSlug,
    displayName: z.string(),
    protocol: SsoProtocol,
  })
  .openapi("SsoProviderSummary");
export type SsoProviderSummary = z.infer<typeof SsoProviderSummary>;

export const LinkedIdentityId = z
  .uuid()
  .brand<"LinkedIdentityId">()
  .openapi("LinkedIdentityId");
export type LinkedIdentityId = z.infer<typeof LinkedIdentityId>;

export const LinkedIdentity = z
  .object({
    id: LinkedIdentityId,
    provider: z.object({
      id: IdentityProviderId,
      slug: ProviderSlug,
      displayName: z.string(),
    }),
    subject: z.string(),
    emailAtLink: Email.nullable(),
    linkedAt: z.iso.datetime(),
    lastLoginAt: z.iso.datetime().nullable(),
  })
  .openapi("LinkedIdentity");
export type LinkedIdentity = z.infer<typeof LinkedIdentity>;

export const SsoDenyReason = z
  .enum([
    "password-only",
    "link-from-settings",
    "deactivated",
    "invite-required",
    "email-in-use",
    "email-missing",
    "identity-in-use",
    "provider-already-linked",
    "state-mismatch",
    "session-changed",
    "provider-disabled",
    "response-refused",
    "unsolicited-response",
  ])
  .openapi("SsoDenyReason");
export type SsoDenyReason = z.infer<typeof SsoDenyReason>;

export const accountSecurityPath = "/settings/account/security";

export const ssoDenyDetail: Record<SsoDenyReason, string> = {
  "password-only": "This account does not sign in through single sign-on.",
  "link-from-settings":
    "Sign in another way, then link this provider in Settings → Security & access. With no other way in, ask the server operator for break-glass access.",
  deactivated: "This account is deactivated.",
  "invite-required": "Ask an admin for an invite.",
  "email-in-use":
    "An account with this email already exists. Sign in to it, then link this provider in Settings → Security & access.",
  "email-missing": "The identity provider did not send an email address.",
  "identity-in-use": "This identity is already linked to another account.",
  "provider-already-linked":
    "This account already has a different identity at this provider. Sign in with that one, or unlink it in Settings → Security & access and try again.",
  "state-mismatch":
    "The identity provider answered a different sign-in than the one this browser started. Try again.",
  "session-changed":
    "The account that started linking is no longer signed in to this browser. Sign in to it, then link the provider again in Settings → Security & access.",
  "provider-disabled":
    "This identity provider is no longer enabled. Sign in another way, or ask an admin.",
  "response-refused":
    "The identity provider's answer was not accepted. Try signing in again. If it keeps failing, ask an admin to check the provider's settings.",
  "unsolicited-response":
    "This provider does not accept sign-in started at the identity provider. Start from the sign-in page.",
};

export const linkFromSettingsReasons: ReadonlySet<SsoDenyReason> = new Set([
  "link-from-settings",
  "email-in-use",
]);

export const IdentityLinkResult = z.union([
  z.literal("linked"),
  z.literal("failed"),
  SsoDenyReason,
]);
export type IdentityLinkResult = z.infer<typeof IdentityLinkResult>;

export type IdentityAtProvider = { providerEnabled: boolean };

export type SignInPaths<Identity extends IdentityAtProvider> = {
  hasPassword: boolean;
  identities: readonly Identity[];
};

export function canSignInWithout<Identity extends IdentityAtProvider>(
  paths: SignInPaths<Identity>,
  passwordSignIn: boolean,
  removed: (identity: Identity) => boolean,
): boolean {
  const passwordAccepted = paths.hasPassword && passwordSignIn;
  return (
    passwordAccepted ||
    paths.identities.some((ref) => ref.providerEnabled && !removed(ref))
  );
}
