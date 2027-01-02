import {
  type ActorId,
  type Email,
  EmailTrust,
  type InviteId,
  WorkspaceRole,
} from "@resolay/schema";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import {
  type Account,
  type Resolution,
  type ResolutionInput,
  resolveAccount,
} from "../src/auth/sso/resolve.ts";

const account: fc.Arbitrary<Account> = fc.record({
  id: fc.uuid().map((id) => id as ActorId),
  role: fc.constantFrom(...WorkspaceRole.options),
  breakGlass: fc.boolean(),
  active: fc.boolean(),
  emailTrusted: fc.boolean(),
});

const domainOfEmail: Record<string, string> = {
  "root@example.com": "example.com",
  "mia@example.com": "example.com",
  "ivy@corp.example": "corp.example",
  "out@elsewhere.example": "elsewhere.example",
  "eve@evil-example.com": "evil-example.com",
  "eve@sub.example.com": "sub.example.com",
  "eve@example.com.evil": "example.com.evil",
};

const email = fc
  .constantFrom(...Object.keys(domainOfEmail))
  .map((value) => value as Email);

function emailIsTrusted(given: ResolutionInput): boolean {
  return (
    given.provider.emailTrust === "always" ||
    (given.provider.emailTrust === "claim" && given.claims.emailVerified)
  );
}

const input: fc.Arbitrary<ResolutionInput> = fc.record({
  intent: fc.oneof(
    fc.constant({ kind: "sign-in" as const }),
    account.map((caller) => ({ kind: "link" as const, caller })),
  ),
  provider: fc.record({
    emailTrust: fc.constantFrom(...EmailTrust.options),
    jit: fc.record({
      enabled: fc.boolean(),
      allowedDomains: fc.subarray(["example.com", "corp.example"]),
    }),
  }),
  claims: fc.record({
    subject: fc.string({ minLength: 1 }),
    email: fc.option(email, { nil: null }),
    emailVerified: fc.boolean(),
    name: fc.option(fc.string(), { nil: null }),
    username: fc.option(fc.string(), { nil: null }),
    groups: fc.array(fc.constantFrom("admins", "staff", "root")),
  }),
  identityOwner: fc.option(account, { nil: null }),
  emailOwner: fc.option(account, { nil: null }),
  pendingInvite: fc.option(
    fc.record({
      id: fc.uuid().map((id) => id as InviteId),
      role: fc.constantFrom(...WorkspaceRole.options),
    }),
    { nil: null },
  ),
});

function accountsIn(given: ResolutionInput): Account[] {
  return [
    given.identityOwner,
    given.emailOwner,
    given.intent.kind === "link" ? given.intent.caller : null,
  ].filter((candidate): candidate is Account => candidate !== null);
}

function admittedAccount(
  given: ResolutionInput,
  decision: Resolution,
): Account | undefined {
  if (
    decision.kind !== "known-identity" &&
    decision.kind !== "link-by-email" &&
    decision.kind !== "link-to-caller"
  ) {
    return undefined;
  }
  return accountsIn(given).find(
    (candidate) => candidate.id === decision.userId,
  );
}

const newcomerSignIn: fc.Arbitrary<ResolutionInput> = input.map((given) => ({
  ...given,
  intent: { kind: "sign-in" },
  identityOwner: null,
  emailOwner: null,
}));

const uninvitedNewcomer: fc.Arbitrary<ResolutionInput> = newcomerSignIn.map(
  (given) => ({ ...given, pendingInvite: null }),
);

const trustedEmailSignIn: fc.Arbitrary<ResolutionInput> = input.map(
  (given) => ({
    ...given,
    intent: { kind: "sign-in" },
    provider: { ...given.provider, emailTrust: "always" },
    identityOwner: null,
  }),
);

const everyDecision = new Set<Resolution["kind"]>([
  "known-identity",
  "link-by-email",
  "link-to-caller",
  "accept-invite",
  "provision",
  "deny",
]);

const property = (
  check: (given: ResolutionInput, decision: Resolution) => void,
) => {
  const reached = new Set<Resolution["kind"]>();
  fc.assert(
    fc.property(
      fc.oneof(
        { weight: 2, arbitrary: input },
        newcomerSignIn,
        uninvitedNewcomer,
        trustedEmailSignIn,
      ),
      (given) => {
        const decision = resolveAccount(given);
        reached.add(decision.kind);
        check(given, decision);
      },
    ),
    { numRuns: 2000 },
  );
  expect(reached).toEqual(everyDecision);
};

describe("account resolution", () => {
  test("the break-glass admin is never signed in or linked by SSO, whatever the claims", () => {
    property((given, decision) => {
      const admitted = admittedAccount(given, decision);
      if (admitted) expect(admitted.breakGlass).toBe(false);
      if (decision.kind === "accept-invite" || decision.kind === "provision") {
        expect(given.emailOwner).toBeNull();
      }
    });
  });

  test("the break-glass admin is refused as password-only where linking would otherwise apply", () => {
    const breakGlass: Account = {
      id: "0190f0f0-0000-7000-8000-000000000001" as ActorId,
      role: "admin",
      breakGlass: true,
      active: true,
      emailTrusted: true,
    };
    const base: ResolutionInput = {
      intent: { kind: "sign-in" },
      provider: {
        emailTrust: "always",
        jit: { enabled: true, allowedDomains: [] },
      },
      claims: {
        subject: "idp-root",
        email: "root@example.com" as Email,
        emailVerified: true,
        name: null,
        username: null,
        groups: [],
      },
      identityOwner: null,
      emailOwner: breakGlass,
      pendingInvite: null,
    };
    expect(resolveAccount(base)).toEqual({
      kind: "deny",
      reason: "password-only",
      userId: breakGlass.id,
    });
    expect(
      resolveAccount({
        ...base,
        intent: { kind: "link", caller: breakGlass },
        emailOwner: null,
      }),
    ).toEqual({ kind: "deny", reason: "password-only", userId: breakGlass.id });
  });

  test("a decision never assigns a role, except an invite's own role to the account it creates", () => {
    property((given, decision) => {
      if (decision.kind === "accept-invite") {
        expect(decision.role).toBe(given.pendingInvite?.role);
      } else {
        expect(decision).not.toHaveProperty("role");
      }
    });
  });

  test("an email never links an admin, a deactivated account, or an account whose own email is not trusted", () => {
    property((given, decision) => {
      if (decision.kind !== "link-by-email") return;
      expect(given.emailOwner).toMatchObject({
        id: decision.userId,
        role: "member",
        breakGlass: false,
        active: true,
        emailTrusted: true,
      });
    });
  });

  test("a deactivated account is never signed in", () => {
    property((given, decision) => {
      const admitted = admittedAccount(given, decision);
      if (admitted && decision.kind !== "link-to-caller") {
        expect(admitted.active).toBe(true);
      }
    });
  });

  test("only a trusted email links an account or accepts an invite", () => {
    property((given, decision) => {
      if (
        decision.kind !== "link-by-email" &&
        decision.kind !== "accept-invite"
      ) {
        return;
      }
      expect(emailIsTrusted(given)).toBe(true);
    });
  });

  test("a known identity decides a sign-in before any email, invite, or JIT rule", () => {
    property((given, decision) => {
      if (given.intent.kind !== "sign-in" || !given.identityOwner) return;
      expect(["known-identity", "deny"]).toContain(decision.kind);
      if (decision.kind === "deny") {
        expect(decision.userId).toBe(given.identityOwner.id);
      } else {
        expect(decision).toEqual({
          kind: "known-identity",
          userId: given.identityOwner.id,
        });
      }
    });
  });

  test("JIT creates an account only when enabled and with no account at the email, and a domain list admits only a trusted email in a listed domain", () => {
    let admittedByList = 0;
    property((given, decision) => {
      if (decision.kind !== "provision") return;
      const { jit } = given.provider;
      expect(jit.enabled).toBe(true);
      expect(decision.email).toBe(given.claims.email);
      expect(decision.emailTrusted).toBe(emailIsTrusted(given));
      expect(given.emailOwner).toBeNull();
      if (jit.allowedDomains.length === 0) return;
      admittedByList++;
      expect(emailIsTrusted(given)).toBe(true);
      expect(jit.allowedDomains).toContain(domainOfEmail[decision.email]);
    });
    expect(admittedByList).toBeGreaterThan(0);
  });

  function newcomer(
    address: string,
    emailTrust: ResolutionInput["provider"]["emailTrust"],
    allowedDomains: string[],
  ): ResolutionInput {
    return {
      intent: { kind: "sign-in" },
      provider: { emailTrust, jit: { enabled: true, allowedDomains } },
      claims: {
        subject: "idp-newcomer",
        email: address as Email,
        emailVerified: false,
        name: null,
        username: null,
        groups: [],
      },
      identityOwner: null,
      emailOwner: null,
      pendingInvite: null,
    };
  }

  test.each([
    "eve@evil-example.com",
    "eve@sub.example.com",
    "eve@example.com.evil",
  ])("JIT limited to example.com refuses the lookalike %s", (address) => {
    expect(
      resolveAccount(newcomer(address, "always", ["example.com"])),
    ).toEqual({ kind: "deny", reason: "invite-required", userId: null });
  });

  test("a domain list needs a trusted email, and an empty list admits an unverified one", () => {
    const address = "eve@example.com";
    expect(
      resolveAccount(newcomer(address, "always", ["example.com"])),
    ).toEqual({ kind: "provision", email: address, emailTrusted: true });
    expect(resolveAccount(newcomer(address, "claim", ["example.com"]))).toEqual(
      { kind: "deny", reason: "invite-required", userId: null },
    );
    expect(resolveAccount(newcomer(address, "never", ["example.com"]))).toEqual(
      { kind: "deny", reason: "invite-required", userId: null },
    );
    expect(resolveAccount(newcomer(address, "never", []))).toEqual({
      kind: "provision",
      email: address,
      emailTrusted: false,
    });
  });

  test("a link from settings links only the caller, and never creates an account", () => {
    property((given, decision) => {
      if (given.intent.kind !== "link") return;
      expect(["link-to-caller", "deny"]).toContain(decision.kind);
      if (decision.kind === "link-to-caller") {
        expect(decision.userId).toBe(given.intent.caller.id);
        expect(given.identityOwner?.id ?? decision.userId).toBe(
          given.intent.caller.id,
        );
      }
    });
  });
});
