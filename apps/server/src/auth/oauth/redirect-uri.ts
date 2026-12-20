export type RedirectTarget = {
  host: string | null;
  appScheme: string | null;
  loopback: boolean;
};

const loopbackHosts = new Set(["127.0.0.1", "[::1]", "localhost"]);

const reverseDomainScheme = /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/;

function isLoopback(url: URL): boolean {
  return loopbackHosts.has(url.hostname.toLowerCase());
}

function appSchemeOf(url: URL): string | null {
  return reverseDomainScheme.test(url.protocol)
    ? url.protocol.slice(0, -1)
    : null;
}

export function redirectTargetOf(value: string): RedirectTarget | null {
  if (value.includes("#") || !URL.canParse(value)) return null;
  const url = new URL(value);
  const appScheme = appSchemeOf(url);
  const loopback = isLoopback(url);
  const accepted =
    url.protocol === "https:" ||
    (url.protocol === "http:" && loopback) ||
    appScheme !== null;
  return accepted ? { host: url.host || null, appScheme, loopback } : null;
}

function loopbackHttpWithoutPort(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.href !== value || url.protocol !== "http:" || !isLoopback(url)) {
    return null;
  }
  url.port = "";
  return url.href;
}

export function isRegisteredRedirectUri(
  registered: readonly string[],
  requested: string,
): boolean {
  const portless = loopbackHttpWithoutPort(requested);
  return registered.some(
    (uri) =>
      uri === requested ||
      (portless !== null && loopbackHttpWithoutPort(uri) === portless),
  );
}

export function redirectWith(
  redirectUri: string,
  parameters: Record<string, string | null>,
): string {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(parameters)) {
    if (value !== null) url.searchParams.append(name, value);
  }
  return url.href;
}
