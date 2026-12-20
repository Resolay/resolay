import {
  ClaimMapping,
  EmailTrust,
  type IdentityProvider,
  IdentityProviderId,
  IssuerUrl,
  JitProvisioning,
  OidcScopes,
  PresetId,
  ProviderSlug,
  SamlSettings,
  type SsoProtocol,
  samlAcsRoute,
  samlMetadataRoute,
  ssoCallbackRoute,
  TokenEndpointAuthMethod,
} from "@resolay/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Queryable, Transaction } from "../../db/client.ts";
import { identityProvider } from "../../db/schema.ts";
import { open, type SecretKey, seal } from "../../secret-box.ts";

const SealedClientSecret = z.base64url().brand<"SealedClientSecret">();
type SealedClientSecret = z.infer<typeof SealedClientSecret>;

export function sealClientSecret(
  key: SecretKey,
  clientSecret: string,
): SealedClientSecret {
  return SealedClientSecret.parse(
    seal(key, clientSecret).toString("base64url"),
  );
}

const StoredOidcConfig = z.object({
  issuer: IssuerUrl,
  clientId: z.string(),
  clientSecret: SealedClientSecret,
  scopes: OidcScopes,
  claims: ClaimMapping,
  tokenEndpointAuthMethod:
    TokenEndpointAuthMethod.default("client_secret_post"),
});
export type StoredOidcConfig = z.infer<typeof StoredOidcConfig>;

const providerColumns = {
  id: IdentityProviderId,
  slug: ProviderSlug,
  displayName: z.string(),
  enabled: z.boolean(),
  preset: PresetId,
  emailTrust: EmailTrust,
  jit: JitProvisioning,
};

const OidcProviderRow = z.object({
  ...providerColumns,
  protocol: z.literal("oidc"),
  config: StoredOidcConfig,
});
export type OidcProvider = z.infer<typeof OidcProviderRow>;

const SamlProviderRow = z.object({
  ...providerColumns,
  protocol: z.literal("saml"),
  config: SamlSettings,
});
export type SamlProvider = z.infer<typeof SamlProviderRow>;

const ProviderRow = z.discriminatedUnion("protocol", [
  OidcProviderRow,
  SamlProviderRow,
]);
export type Provider = z.infer<typeof ProviderRow>;

export function parseProviderRow(row: unknown): Provider {
  return ProviderRow.parse(row);
}

function providerUrl(path: string, publicUrl: URL, slug: ProviderSlug): URL {
  return new URL(path.replace("{slug}", slug), publicUrl);
}

export function callbackUrl(publicUrl: URL, slug: ProviderSlug): URL {
  return providerUrl(ssoCallbackRoute.path, publicUrl, slug);
}

export function samlAcsUrl(publicUrl: URL, slug: ProviderSlug): URL {
  return providerUrl(samlAcsRoute.path, publicUrl, slug);
}

export function samlMetadataUrl(publicUrl: URL, slug: ProviderSlug): URL {
  return providerUrl(samlMetadataRoute.path, publicUrl, slug);
}

export function toIdentityProvider(
  provider: Provider,
  publicUrl: URL,
): IdentityProvider {
  if (provider.protocol === "saml") {
    return {
      ...provider,
      acsUrl: samlAcsUrl(publicUrl, provider.slug).href,
      metadataUrl: samlMetadataUrl(publicUrl, provider.slug).href,
    };
  }
  const { clientSecret: _secret, ...config } = provider.config;
  return {
    ...provider,
    config,
    redirectUri: callbackUrl(publicUrl, provider.slug).href,
  };
}

export function clientSecretOf(provider: OidcProvider, key: SecretKey): string {
  try {
    return open(key, Buffer.from(provider.config.clientSecret, "base64url"));
  } catch (cause) {
    throw new Error(
      `The client secret of identity provider ${provider.slug} does not decrypt. Was RESOLAY_SECRET_KEY changed?`,
      { cause },
    );
  }
}

export async function findProvider(
  db: Queryable,
  slug: ProviderSlug,
): Promise<Provider | null> {
  const [row] = await db
    .select()
    .from(identityProvider)
    .where(eq(identityProvider.slug, slug));
  return row ? parseProviderRow(row) : null;
}

export const ProviderBinding = z.object({
  id: IdentityProviderId,
  issuer: z.string(),
});
export type ProviderBinding = z.infer<typeof ProviderBinding>;

export function bindingOf(provider: Provider): ProviderBinding {
  return {
    id: provider.id,
    issuer:
      provider.protocol === "saml"
        ? provider.config.idpEntityId
        : provider.config.issuer,
  };
}

function providerWithId(db: Queryable, id: IdentityProviderId) {
  return db.select().from(identityProvider).where(eq(identityProvider.id, id));
}

export async function providerById(
  db: Queryable,
  id: IdentityProviderId,
): Promise<Provider | null> {
  const [row] = await providerWithId(db, id);
  return row ? parseProviderRow(row) : null;
}

export async function holdProvider(
  tx: Transaction,
  id: IdentityProviderId,
): Promise<Provider | null> {
  const [row] = await providerWithId(tx, id).for("share");
  return row ? parseProviderRow(row) : null;
}

export function enabledWith<Protocol extends SsoProtocol>(
  provider: Provider | null,
  protocol: Protocol,
): Extract<Provider, { protocol: Protocol }> | null {
  return provider?.enabled && provider.protocol === protocol
    ? (provider as Extract<Provider, { protocol: Protocol }>)
    : null;
}
