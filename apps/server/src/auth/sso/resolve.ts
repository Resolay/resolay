import type {
  ActorId,
  Email,
  EmailTrust,
  InviteId,
  JitProvisioning,
  SsoDenyReason,
  WorkspaceRole,
} from "@resolay/schema";

export type SsoClaims = {
  subject: string;
  email: Email | null;
  emailVerified: boolean;
  name: string | null;
  username: string | null;
  groups: string[];
};

export type Account = {
  id: ActorId;
  role: WorkspaceRole;
  breakGlass: boolean;
  active: boolean;
  emailTrusted: boolean;
};

export type SsoIntent = { kind: "sign-in" } | { kind: "link"; caller: Account };

export type ResolutionInput = {
  intent: SsoIntent;
  provider: { emailTrust: EmailTrust; jit: JitProvisioning };
  claims: SsoClaims;
  identityOwner: Account | null;
  emailOwner: Account | null;
  pendingInvite: { id: InviteId; role: WorkspaceRole } | null;
};

export type Resolution =
  | { kind: "known-identity"; userId: ActorId }
  | { kind: "link-by-email"; userId: ActorId }
  | {
      kind: "accept-invite";
      inviteId: InviteId;
      role: WorkspaceRole;
      email: Email;
    }
  | { kind: "provision"; email: Email; emailTrusted: boolean }
  | { kind: "link-to-caller"; userId: ActorId }
  | { kind: "deny"; reason: SsoDenyReason; userId: ActorId | null };

const emailIsTrusted: Record<EmailTrust, (claims: SsoClaims) => boolean> = {
  claim: (claims) => claims.emailVerified,
  always: () => true,
  never: () => false,
};

function deny(reason: SsoDenyReason, account: Account | null): Resolution {
  return { kind: "deny", reason, userId: account?.id ?? null };
}

function emailDomain(email: Email): string {
  return email.slice(email.lastIndexOf("@") + 1);
}

function jitAdmits(
  jit: JitProvisioning,
  email: Email,
  trusted: boolean,
): boolean {
  if (!jit.enabled) return false;
  if (jit.allowedDomains.length === 0) return true;
  return trusted && jit.allowedDomains.includes(emailDomain(email));
}

function resolveLink(
  caller: Account,
  identityOwner: Account | null,
): Resolution {
  if (caller.breakGlass) return deny("password-only", caller);
  if (!caller.active) return deny("deactivated", caller);
  if (identityOwner && identityOwner.id !== caller.id) {
    return deny("identity-in-use", caller);
  }
  return { kind: "link-to-caller", userId: caller.id };
}

export function resolveAccount(input: ResolutionInput): Resolution {
  const { intent, provider, claims, identityOwner, emailOwner } = input;
  if (intent.kind === "link") return resolveLink(intent.caller, identityOwner);

  if (identityOwner) {
    if (identityOwner.breakGlass) return deny("password-only", identityOwner);
    if (!identityOwner.active) return deny("deactivated", identityOwner);
    return { kind: "known-identity", userId: identityOwner.id };
  }

  const { email } = claims;
  if (email === null) return deny("email-missing", null);
  const trusted = emailIsTrusted[provider.emailTrust](claims);

  if (trusted && emailOwner?.active) {
    if (emailOwner.breakGlass) return deny("password-only", emailOwner);
    if (emailOwner.role === "admin") {
      return deny("link-from-settings", emailOwner);
    }
    if (!emailOwner.emailTrusted) return deny("email-in-use", emailOwner);
    return { kind: "link-by-email", userId: emailOwner.id };
  }

  if (trusted && input.pendingInvite) {
    if (emailOwner) return deny("email-in-use", emailOwner);
    const { id, role } = input.pendingInvite;
    return { kind: "accept-invite", inviteId: id, role, email };
  }

  if (jitAdmits(provider.jit, email, trusted)) {
    if (emailOwner) return deny("email-in-use", emailOwner);
    return { kind: "provision", email, emailTrusted: trusted };
  }

  return deny("invite-required", null);
}
