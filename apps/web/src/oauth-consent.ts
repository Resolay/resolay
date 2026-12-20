import type { OAuthConsent } from "@resolay/schema";

export function approvalDestination({
  redirectHost,
  redirectAppScheme,
}: Pick<OAuthConsent, "redirectHost" | "redirectAppScheme">): string {
  if (redirectAppScheme === null) return redirectHost ?? "";
  const app = `the app that handles ${redirectAppScheme}:`;
  return redirectHost === null ? app : `${app} (${redirectHost})`;
}
