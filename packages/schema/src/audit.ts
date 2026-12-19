import { z } from "@hono/zod-openapi";

export const auditEntryTypes = {
  setup:
    "The workspace and its break-glass admin were created, through the setup page or the server CLI.",
  login:
    "A person signed in with a password or a sign-in link, or the attempt failed or was refused.",
  logout: "A person signed out, which ended their browser session.",
  inviteAccept:
    "A person accepted an invite with a password and joined the workspace.",
  adminCreate: "The server CLI created an admin after setup.",
  resetPassword:
    "The server CLI set a new password for a person and ended their sessions and personal access tokens.",
  setPolicy: "An admin turned password sign-in on or off.",
  transferBreakGlass:
    "The server CLI made another person the break-glass admin.",
  breakGlass: "The server CLI printed a one-time sign-in link for an admin.",
  deactivate: "The server CLI deactivated a person and ended their access.",
  userUpdate:
    "An admin changed a person's role, or deactivated or reactivated them.",
  ssoLogin:
    "A person signed in through single sign-on, or the attempt failed or was refused.",
  ssoLink:
    "A person linked a single sign-on identity to their account, or the attempt failed or was refused.",
  ssoUnlink:
    "A person unlinked a single sign-on identity from their account, or was refused because it was their last way to sign in.",
  identityProviderChange:
    "An admin added, changed, or deleted a single sign-on identity provider.",
  clientAuth:
    "An agent's client ID and secret were refused at the token endpoint, or refused unchecked after too many failures.",
  totpEnable:
    "A person turned on two-factor authentication with an authenticator app.",
  totpDisable: "A person turned off two-factor authentication.",
  totpReset:
    "An admin or the server CLI removed a person's two-factor authentication.",
  recoveryCodesRegenerate: "A person replaced their two-factor recovery codes.",
} as const;

export type AuditEntryType = keyof typeof auditEntryTypes;

export const AuditEntryType = z
  .enum(Object.keys(auditEntryTypes) as AuditEntryType[])
  .openapi("AuditEntryType");
