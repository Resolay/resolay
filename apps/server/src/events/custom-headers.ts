import {
  isReservedWebhookHeaderName,
  type WebhookCustomHeaderInput,
} from "@resolay/schema";
import type { StoredCustomHeader } from "../db/schema.ts";
import {
  isSecretAuthenticationFailure,
  open,
  type SecretKey,
  seal,
} from "../secret-box.ts";

export const customHeadersUnreadable = "custom-headers-unreadable";

export type Destination = { url: string; customHeaders: StoredCustomHeader[] };

export type DestinationChange = {
  url?: string | undefined;
  customHeaders?: readonly WebhookCustomHeaderInput[] | undefined;
};

function bindingOf(url: string, name: string): string {
  return `webhook-custom-header\n${name.toLowerCase()}\n${url}`;
}

export function sealCustomHeaders(
  key: SecretKey,
  url: string,
  headers: readonly WebhookCustomHeaderInput[],
): StoredCustomHeader[] {
  return headers.map(({ name, value }) => ({
    name,
    sealedValue: seal(key, value, bindingOf(url, name)).toString("base64"),
  }));
}

export class CustomHeadersWithoutUrl extends Error {
  constructor() {
    super("Custom headers came without the URL they are for");
  }
}

export function customHeadersAfter(
  key: SecretKey,
  stored: Destination,
  change: DestinationChange,
): StoredCustomHeader[] {
  const { url, customHeaders } = change;
  if (customHeaders === undefined) {
    return url === undefined || url === stored.url ? stored.customHeaders : [];
  }
  if (customHeaders.length === 0) return [];
  if (url === undefined) throw new CustomHeadersWithoutUrl();
  return sealCustomHeaders(key, url, customHeaders);
}

export function openCustomHeaders(
  key: SecretKey,
  { url, customHeaders }: Destination,
): Record<string, string> | null {
  const opened: Record<string, string> = {};
  for (const { name, sealedValue } of customHeaders) {
    if (isReservedWebhookHeaderName(name)) continue;
    try {
      opened[name] = open(
        key,
        Buffer.from(sealedValue, "base64"),
        bindingOf(url, name),
      );
    } catch (error) {
      if (isSecretAuthenticationFailure(error)) return null;
      throw error;
    }
  }
  return opened;
}
