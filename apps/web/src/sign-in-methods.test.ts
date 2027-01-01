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
  test.each([
    ["OpenID Connect", google, "/api/v1/auth/sso/google/start"],
    ["SAML", corp, "/api/v1/auth/saml/corp/start"],
  ])("of a %s provider starts at its route", (_, provider, path) => {
    expect(ssoStartPath(provider)).toBe(path);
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
  const refused = { allowed: false, reason: onlyWayInReason };
  const allowed = { allowed: true };
  const passwordOff = { hasPassword: true, passwordSignIn: false };
  const both = [corpIdentity, googleIdentity];

  test.each<[string, Partial<SignInMethodsInputs>, object[]]>([
    ["no password", { identities: [corpIdentity] }, [refused]],
    [
      "a password while password sign-in is off",
      { ...passwordOff, identities: [corpIdentity] },
      [refused],
    ],
    [
      "a password while password sign-in is on",
      { hasPassword: true, identities: [corpIdentity] },
      [allowed],
    ],
    [
      "two identities and no password that counts",
      { ...passwordOff, identities: both },
      [allowed, allowed],
    ],
    [
      "one of two identities at a disabled provider",
      { ...passwordOff, identities: both, enabledProviders: [corp] },
      [refused, allowed],
    ],
  ])("keeps a way in with %s", (_, inputs, unlinks) => {
    expect(unlinkOf(inputs)).toEqual(unlinks);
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
  test.each([
    ["linked", { tone: "success", text: "Linked Corp." }],
    [
      "provider-already-linked",
      { tone: "error", text: ssoDenyDetail["provider-already-linked"] },
    ],
    [
      "failed",
      { tone: "error", text: expect.stringContaining("nothing was linked") },
    ],
  ] as const)("the %s result has its notice", (result, notice) => {
    expect(linkResultNotice(result, "Corp")).toEqual(notice);
  });
});
