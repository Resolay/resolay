import {
  createIdentityProviderRoute,
  deleteIdentityProviderRoute,
  updateAuthPolicyRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { signedInApi } from "./api.ts";
import { admin, uniqueSuffix } from "./instance.ts";

const unreachable = {
  issuer: "https://203.0.113.21",
  clientId: "enabled-sso",
  clientSecret: "enabled-sso-secret",
};

async function addEnabledProvider(
  api: Client,
  { issuer, clientId, clientSecret }: typeof unreachable,
) {
  const suffix = uniqueSuffix(8);
  const displayName = `Enabled SSO ${suffix}`;
  const { id } = await api.request(createIdentityProviderRoute, {
    body: {
      preset: "generic-oidc",
      slug: `enabled-${suffix}`,
      displayName,
      fields: { issuer, clientId, clientSecret },
    },
  });
  return { id, displayName };
}

export async function withEnabledProvider(
  run: (setup: { api: Client; displayName: string }) => Promise<void>,
  provider = unreachable,
) {
  const api = await signedInApi(admin);
  const { id, displayName } = await addEnabledProvider(api, provider);
  try {
    await run({ api, displayName });
  } finally {
    await api.request(updateAuthPolicyRoute, {
      body: { passwordSignIn: true },
    });
    await api.request(deleteIdentityProviderRoute, { params: { id } });
  }
}
