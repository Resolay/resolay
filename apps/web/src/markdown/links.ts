import { taskIdentifierPattern } from "@resolay/schema";
import { createContext } from "react";

export const LinksAsText = createContext(false);

export { safeHref } from "@resolay/schema";

export const mentionPattern = /(?<![\w@.-])@([a-z0-9][a-z0-9_-]{0,38})/gi;

export function linkDestination(url: string, original: string): string {
  return url === original
    ? url
    : Array.from(url, (char) => {
        const code = char.charCodeAt(0);
        return code <= 32 ||
          (code >= 127 && code <= 159) ||
          "()<>\\".includes(char)
          ? encodeURIComponent(char).replace(
              /[()]/g,
              (value) => `%${value.charCodeAt(0).toString(16).toUpperCase()}`,
            )
          : char;
      }).join("");
}

export function taskUrl(origin: string, identifier: string): string {
  return new URL(`/tasks/${identifier}`, origin).toString();
}

const taskPath = /^\/tasks\/([^/]+)$/;

export function taskIdentifierOfUrl(
  href: string,
  origin: string,
): string | null {
  try {
    const url = new URL(href, origin);
    if (url.origin !== new URL(origin).origin) return null;
    const identifier = taskPath.exec(url.pathname)?.[1];
    return identifier !== undefined && taskIdentifierPattern.test(identifier)
      ? identifier
      : null;
  } catch {
    return null;
  }
}

export function pastedTaskIdentifier(
  text: string,
  origin: string,
  projectKeys: readonly string[],
): string | null {
  const pasted = text.trim();
  const key = taskIdentifierPattern.exec(pasted)?.[1];
  if (key !== undefined) return projectKeys.includes(key) ? pasted : null;
  return isBareUrl(pasted) ? taskIdentifierOfUrl(pasted, origin) : null;
}

export function isBareUrl(text: string): boolean {
  return /^https?:\/\/\S+$/.test(text);
}
