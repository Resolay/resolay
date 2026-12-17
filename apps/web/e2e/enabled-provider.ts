import { randomBytes } from "node:crypto";
import {
  createIdentityProviderRoute,
  deleteIdentityProviderRoute,
  updateAuthPolicyRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { signedInApi } from "./api.ts";
import { admin } from "./instance.ts";

async function addEnabledProvider(api: Client) {
  const suffix = randomBytes(4).toString("hex");
  const displayName = `Enabled SSO ${suffix}`;
  const { id } = await api.request(createIdentityProviderRoute, {
    body: {
      preset: "generic-oidc",
      slug: `enabled-${suffix}`,
      displayName,
      fields: {
        issuer: "https://enabled-sso.example.test",
        clientId: "enabled-sso",
        clientSecret: "enabled-sso-secret",
      },
    },
  });
  return { id, displayName };
}

export async function withEnabledProvider(
  run: (setup: { api: Client; displayName: string }) => Promise<void>,
) {
  const api = await signedInApi(admin);
  const provider = await addEnabledProvider(api);
  try {
    await run({ api, displayName: provider.displayName });
  } finally {
    await api.request(updateAuthPolicyRoute, {
      body: { passwordSignIn: true },
    });
    await api.request(deleteIdentityProviderRoute, {
      params: { id: provider.id },
    });
  }
}
