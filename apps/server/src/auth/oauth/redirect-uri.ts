export type RedirectTarget = {
  host: string | null;
  appScheme: string | null;
  loopback: boolean;
};

const loopbackHosts = new Set(["127.0.0.1", "[::1]", "localhost"]);

const reverseDomainScheme = /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/;

const responseParameters = new Set([
  "code",
  "state",
  "iss",
  "error",
  "error_description",
  "error_uri",
]);

export function isLoopback(url: URL): boolean {
  return loopbackHosts.has(url.hostname.toLowerCase());
}

function appSchemeOf(url: URL): string | null {
  return reverseDomainScheme.test(url.protocol)
    ? url.protocol.slice(0, -1)
    : null;
}

export function redirectTargetOf(value: string): RedirectTarget | null {
  if (value.includes("#") || value.includes("\0") || !URL.canParse(value)) {
    return null;
  }
  const url = new URL(value);
  const appScheme = appSchemeOf(url);
  const loopback = isLoopback(url);
  const accepted =
    (url.protocol === "https:" ||
      (url.protocol === "http:" && loopback) ||
      appScheme !== null) &&
    ![...url.searchParams.keys()].some((name) => responseParameters.has(name));
  return accepted ? { host: url.host || null, appScheme, loopback } : null;
}

export function redirectUriHasCredentials(value: string): boolean {
  const url = URL.parse(value);
  return Boolean(url?.username || url?.password);
}

const httpHostPortRest = /^http:\/\/(\[[^\]]*\]|[^/?:]*)(?::\d+)?([/?].*)?$/;

function loopbackHttpWithoutPort(value: string): string | null {
  const [, host = "", rest = ""] = httpHostPortRest.exec(value) ?? [];
  return loopbackHosts.has(host) ? `http://${host}${rest}` : null;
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
  const answer = new URLSearchParams(
    Object.entries(parameters).flatMap(([name, value]) =>
      value === null ? [] : [[name, value]],
    ),
  );
  url.search = url.search ? `${url.search}&${answer}` : `${answer}`;
  return url.href;
}
