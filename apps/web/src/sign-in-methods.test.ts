import {
  LinkedIdentity,
  SsoProviderSummary,
  ssoDenyDetail,
  ssoStartPath,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  linkResultNotice,
  onlyWayInReason,
  type SignInMethodsInputs,
  signInMethodsOf,
} from "./sign-in-methods.ts";

const corp = SsoProviderSummary.parse({
  slug: "corp",
  displayName: "Corp",
  protocol: "saml",
});
const google = SsoProviderSummary.parse({
  slug: "google",
  displayName: "Google",
  protocol: "oidc",
});

describe("the sign-in button of a provider", () => {
  test("an OpenID Connect provider starts at the single sign-on route", () => {
    expect(ssoStartPath(google)).toBe("/api/v1/auth/sso/google/start");
  });

  test("a SAML provider starts at the SAML route", () => {
    expect(ssoStartPath(corp)).toBe("/api/v1/auth/saml/corp/start");
  });
});

function identityAt(provider: SsoProviderSummary, id: string): LinkedIdentity {
  return LinkedIdentity.parse({
    id,
    provider: {
      id: "01970000-0000-7000-8000-0000000000aa",
      ...provider,
    },
    subject: `subject-${provider.slug}`,
    emailAtLink: "mia@example.test",
    linkedAt: "2026-12-01T00:00:00.000Z",
    lastLoginAt: null,
  });
}

const corpIdentity = identityAt(corp, "01970000-0000-7000-8000-000000000001");
const googleIdentity = identityAt(
  google,
  "01970000-0000-7000-8000-000000000002",
);

const base: SignInMethodsInputs = {
  hasPassword: false,
  passwordSignIn: true,
  breakGlass: false,
  identities: [],
  enabledProviders: [corp, google],
};

function unlinkOf(inputs: Partial<SignInMethodsInputs>) {
  return signInMethodsOf({ ...base, ...inputs }).identities.map(
    ({ unlink }) => unlink,
  );
}

describe("unlinking", () => {
  test("the only identity of an account without a password cannot be unlinked", () => {
    expect(unlinkOf({ identities: [corpIdentity] })).toEqual([
      { allowed: false, reason: onlyWayInReason },
    ]);
  });

  test("with password sign-in off, a password does not keep the only identity unlinkable", () => {
    expect(
      unlinkOf({
        hasPassword: true,
        passwordSignIn: false,
        identities: [corpIdentity],
      }),
    ).toEqual([{ allowed: false, reason: onlyWayInReason }]);
  });

  test("with password sign-in on, a password lets the only identity be unlinked", () => {
    expect(unlinkOf({ hasPassword: true, identities: [corpIdentity] })).toEqual(
      [{ allowed: true }],
    );
  });

  test("with two identities and no password that counts, either one can be unlinked", () => {
    expect(
      unlinkOf({
        hasPassword: true,
        passwordSignIn: false,
        identities: [corpIdentity, googleIdentity],
      }),
    ).toEqual([{ allowed: true }, { allowed: true }]);
  });

  test("with no password that counts, an identity whose only other identity is at a disabled provider cannot be unlinked", () => {
    expect(
      unlinkOf({
        hasPassword: true,
        passwordSignIn: false,
        identities: [corpIdentity, googleIdentity],
        enabledProviders: [corp],
      }),
    ).toEqual([{ allowed: false, reason: onlyWayInReason }, { allowed: true }]);
  });
});

describe("methods", () => {
  test("a password is listed, and counts only while password sign-in is on", () => {
    expect(signInMethodsOf(base).password).toBeNull();
    expect(signInMethodsOf({ ...base, hasPassword: true }).password).toEqual({
      counts: true,
    });
    expect(
      signInMethodsOf({ ...base, hasPassword: true, passwordSignIn: false })
        .password,
    ).toEqual({ counts: false });
  });

  test("an enabled provider is offered for linking only while the account has no identity there", () => {
    expect(
      signInMethodsOf({ ...base, identities: [corpIdentity] }).linkable,
    ).toEqual([google]);
  });

  test("the break-glass admin is offered no provider to link", () => {
    expect(
      signInMethodsOf({ ...base, hasPassword: true, breakGlass: true })
        .linkable,
    ).toEqual([]);
  });
});

describe("link results", () => {
  test("a linked result names the provider", () => {
    expect(linkResultNotice("linked", "Corp")).toEqual({
      tone: "success",
      text: "Linked Corp.",
    });
  });

  test("a refused link shows the reason in words", () => {
    expect(linkResultNotice("provider-already-linked", "Corp")).toEqual({
      tone: "error",
      text: ssoDenyDetail["provider-already-linked"],
    });
  });

  test("a link the provider did not finish says nothing was linked", () => {
    expect(linkResultNotice("failed", "Corp")).toMatchObject({
      tone: "error",
      text: expect.stringContaining("nothing was linked"),
    });
  });
});
