import type { ClientInfo } from "../sessions.ts";

export type OAuthAdmin = { userId: string; client: ClientInfo };

export function clientAllowed(client: { disabled: boolean }): boolean {
  return !client.disabled;
}
