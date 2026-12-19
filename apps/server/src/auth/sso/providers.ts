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
  ssoCallbackRoute,
  TokenEndpointAuthMethod,
} from "@resolay/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Queryable } from "../../db/client.ts";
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

const ProviderRow = z.object({
  id: IdentityProviderId,
  slug: ProviderSlug,
  displayName: z.string(),
  enabled: z.boolean(),
  preset: PresetId,
  protocol: z.literal("oidc"),
  config: StoredOidcConfig,
  emailTrust: EmailTrust,
  jit: JitProvisioning,
});
export type OidcProvider = z.infer<typeof ProviderRow>;

export function parseProviderRow(row: unknown): OidcProvider {
  return ProviderRow.parse(row);
}

export function callbackUrl(publicUrl: URL, slug: ProviderSlug): URL {
  return new URL(ssoCallbackRoute.path.replace("{slug}", slug), publicUrl);
}

export function toIdentityProvider(
  provider: OidcProvider,
  publicUrl: URL,
): IdentityProvider {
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
): Promise<OidcProvider | null> {
  const [row] = await db
    .select()
    .from(identityProvider)
    .where(eq(identityProvider.slug, slug));
  return row ? parseProviderRow(row) : null;
}

export async function findEnabledProvider(
  db: Queryable,
  slug: ProviderSlug,
): Promise<OidcProvider | null> {
  const provider = await findProvider(db, slug);
  return provider?.enabled ? provider : null;
}
