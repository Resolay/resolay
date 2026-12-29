const allowedProtocols = new Set(["http:", "https:", "mailto:"]);
const resolutionBase = "https://relative.invalid/";

export const addressWhitespace = /[ \t\r\n]/;
export const mentionPattern =
  /(?<![\w@.-])@([a-z0-9][a-z0-9_-]{0,38})(?![a-z0-9_-]*\/[a-z0-9])/gi;

export function safeHref(href: string): string | null {
  try {
    return allowedProtocols.has(new URL(href, resolutionBase).protocol)
      ? href
      : null;
  } catch {
    return null;
  }
}

type LinkRules = {
  normalizeLink: (url: string) => string;
  validateLink: (url: string) => boolean;
};

export function applyLinkRules(markdown: LinkRules): void {
  const { normalizeLink } = markdown;
  markdown.normalizeLink = (url) =>
    addressWhitespace.test(url) ? url : normalizeLink(url);
  markdown.validateLink = (url) => safeHref(url) !== null;
}
