import {
  OidcIdentityProvider,
  type OidcIdentityProviderPreset,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  createBodyOf,
  type ProviderChangeInputs,
  type ProviderSettingsInputs,
  redirectUriOf,
  updateBodyOf,
} from "./identity-providers.ts";

const authentik: OidcIdentityProviderPreset = {
  id: "authentik-oidc",
  protocol: "oidc",
  label: "Authentik",
  fields: [
    {
      name: "baseUrl",
      label: "Authentik URL",
      help: "The address Authentik answers on.",
      secret: false,
      required: true,
    },
    {
      name: "applicationSlug",
      label: "Application slug",
      help: "The slug of the Authentik application.",
      secret: false,
      required: true,
    },
    {
      name: "clientId",
      label: "Client ID",
      help: "",
      secret: false,
      required: true,
    },
    {
      name: "clientSecret",
      label: "Client secret",
      help: "",
      secret: true,
      required: true,
    },
  ],
  defaults: {
    emailTrust: "claim",
    tokenEndpointAuthMethod: "client_secret_post",
    scopes: ["openid", "email", "profile"],
    claims: {
      email: "email",
      emailVerified: "email_verified",
      name: "name",
      username: "preferred_username",
      groups: null,
    },
  },
  notes: "Create an OAuth2/OpenID provider in Authentik.",
};

const settings: ProviderSettingsInputs = {
  displayName: "Company SSO",
  enabled: true,
  emailTrust: "claim",
  jit: false,
  allowedDomains: "",
  scopes: "openid email profile",
  claims: {
    email: "email",
    emailVerified: "email_verified",
    name: "name",
    username: "preferred_username",
    groups: "",
  },
};

describe("redirectUriOf", () => {
  test("is the single sign-on callback of the slug on the origin the app is served from", () => {
    expect(redirectUriOf("http://127.0.0.1:4329", "idp-7f3a")).toBe(
      "http://127.0.0.1:4329/api/v1/auth/sso/idp-7f3a/callback",
    );
    expect(redirectUriOf("https://resolay.example.test", "authentik")).toBe(
      "https://resolay.example.test/api/v1/auth/sso/authentik/callback",
    );
  });

  test("a slug of 63 characters still has a redirect URI", () => {
    expect(redirectUriOf("https://resolay.example.test", "a".repeat(63))).toBe(
      `https://resolay.example.test/api/v1/auth/sso/${"a".repeat(63)}/callback`,
    );
  });

  test.each([
    ["an empty slug", ""],
    ["uppercase letters", "Authentik"],
    ["a leading hyphen", "-authentik"],
    ["an underscore", "auth_entik"],
    ["a space", "auth entik"],
    ["a slash", "auth/entik"],
    ["64 characters", "a".repeat(64)],
  ])("a slug with %s has no redirect URI", (_, slug) => {
    expect(redirectUriOf("https://resolay.example.test", slug)).toBeNull();
  });
});

describe("createBodyOf", () => {
  const typed = {
    ...settings,
    slug: "company",
    fields: {
      baseUrl: "https://idp.example.test",
      applicationSlug: "resolay",
      clientId: "client-1",
      clientSecret: "s3cret",
    },
  };

  test("sends the preset, slug, settings, each preset field, scopes and claims from the form", () => {
    expect(
      createBodyOf(authentik, {
        ...typed,
        enabled: false,
        emailTrust: "always",
        jit: true,
        allowedDomains: "example.test",
        claims: { ...settings.claims, groups: "groups" },
      }),
    ).toEqual({
      preset: "authentik-oidc",
      slug: "company",
      displayName: "Company SSO",
      enabled: false,
      fields: {
        baseUrl: "https://idp.example.test",
        applicationSlug: "resolay",
        clientId: "client-1",
        clientSecret: "s3cret",
      },
      emailTrust: "always",
      jit: { enabled: true, allowedDomains: ["example.test"] },
      scopes: ["openid", "email", "profile"],
      claims: {
        email: "email",
        emailVerified: "email_verified",
        name: "name",
        username: "preferred_username",
        groups: "groups",
      },
    });
  });

  test("sends the fields of the chosen preset only, not values typed for another preset", () => {
    const body = createBodyOf(authentik, {
      ...typed,
      fields: { ...typed.fields, issuer: "https://other.example.test" },
    });
    expect(body.fields).toEqual(typed.fields);
  });

  test("sends a preset field that is not required as an empty string when it is left blank or missing from the form", () => {
    const withOptionalField: OidcIdentityProviderPreset = {
      ...authentik,
      fields: [
        ...authentik.fields,
        {
          name: "authorizationServerId",
          label: "Authorization server ID",
          help: "",
          secret: false,
          required: false,
        },
      ],
    };
    expect(createBodyOf(withOptionalField, typed).fields).toEqual({
      ...typed.fields,
      authorizationServerId: "",
    });
    expect(
      createBodyOf(withOptionalField, {
        ...typed,
        fields: { ...typed.fields, authorizationServerId: "" },
      }).fields,
    ).toEqual({ ...typed.fields, authorizationServerId: "" });
  });

  test("splits allowed email domains on commas and whitespace and drops empty entries", () => {
    const domainsOf = (allowedDomains: string) =>
      createBodyOf(authentik, { ...typed, allowedDomains }).jit?.allowedDomains;
    expect(
      domainsOf(
        " example.test, corp.example.test\n\n,  ,other.example.test\tlast.example.test ",
      ),
    ).toEqual([
      "example.test",
      "corp.example.test",
      "other.example.test",
      "last.example.test",
    ]);
    expect(domainsOf("")).toEqual([]);
    expect(domainsOf(" , ")).toEqual([]);
  });

  test("splits scopes on whitespace", () => {
    expect(
      createBodyOf(authentik, { ...typed, scopes: " openid  email\tgroups\n" })
        .scopes,
    ).toEqual(["openid", "email", "groups"]);
  });

  test("an empty groups claim is sent as no groups claim", () => {
    expect(createBodyOf(authentik, typed).claims?.groups).toBeNull();
    expect(
      createBodyOf(authentik, {
        ...typed,
        claims: { ...settings.claims, groups: "  " },
      }).claims?.groups,
    ).toBeNull();
  });
});

describe("updateBodyOf", () => {
  const provider = OidcIdentityProvider.parse({
    id: "0e8f2b4c-6f8a-4d7e-9a51-3c2d1b0a9f8e",
    slug: "company",
    displayName: "Company SSO",
    enabled: true,
    preset: "authentik-oidc",
    protocol: "oidc",
    config: {
      issuer: "https://idp.example.test/application/o/resolay/",
      clientId: "client-1",
      tokenEndpointAuthMethod: "client_secret_basic",
      scopes: ["openid", "email", "profile"],
      claims: {
        email: "email",
        emailVerified: "email_verified",
        name: "name",
        username: "preferred_username",
        groups: null,
      },
    },
    emailTrust: "claim",
    jit: { enabled: false, allowedDomains: [] },
    redirectUri:
      "https://resolay.example.test/api/v1/auth/sso/company/callback",
  });

  const unchanged: ProviderChangeInputs = {
    ...settings,
    issuer: "https://idp.example.test/application/o/resolay/",
    clientId: "client-1",
    newClientSecret: "",
  };

  test("leaves the client secret out unless the admin replaces it", () => {
    const body = updateBodyOf(provider, {
      ...unchanged,
      clientId: "client-2",
    });
    expect(body.config).toEqual({ clientId: "client-2" });
    expect(JSON.stringify(body)).not.toContain("clientSecret");
  });

  test("sends a replacement client secret exactly as the admin typed it", () => {
    expect(
      updateBodyOf(provider, { ...unchanged, newClientSecret: " n3w secret " })
        .config,
    ).toEqual({ clientSecret: " n3w secret " });
  });

  test("a replacement made only of whitespace keeps the current client secret", () => {
    expect(
      updateBodyOf(provider, { ...unchanged, newClientSecret: " \t " }).config,
    ).toBeUndefined();
  });

  test("an unchanged form sends the settings and no configuration", () => {
    expect(updateBodyOf(provider, unchanged)).toEqual({
      displayName: "Company SSO",
      enabled: true,
      emailTrust: "claim",
      jit: { enabled: false, allowedDomains: [] },
    });
  });

  test("sends the issuer, client ID, scopes and claims only when they differ from the provider", () => {
    expect(
      updateBodyOf(provider, {
        ...unchanged,
        issuer: "https://idp.example.test/application/o/other/",
        scopes: "openid email profile groups",
        claims: { ...settings.claims, groups: "groups" },
      }).config,
    ).toEqual({
      issuer: "https://idp.example.test/application/o/other/",
      scopes: ["openid", "email", "profile", "groups"],
      claims: {
        email: "email",
        emailVerified: "email_verified",
        name: "name",
        username: "preferred_username",
        groups: "groups",
      },
    });
    expect(
      updateBodyOf(provider, {
        ...unchanged,
        scopes: " openid\temail  profile",
      }).config,
    ).toBeUndefined();
  });

  test("sends the display name, enabled, email trust and provisioning from the form", () => {
    expect(
      updateBodyOf(provider, {
        ...unchanged,
        displayName: "Staff SSO",
        enabled: false,
        emailTrust: "never",
        jit: true,
        allowedDomains: "example.test, corp.example.test",
      }),
    ).toEqual({
      displayName: "Staff SSO",
      enabled: false,
      emailTrust: "never",
      jit: {
        enabled: true,
        allowedDomains: ["example.test", "corp.example.test"],
      },
    });
  });
});
