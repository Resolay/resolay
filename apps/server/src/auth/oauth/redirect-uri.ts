type RedirectUriKind = "https" | "loopback" | "private-use";

export type RedirectTarget = { kind: RedirectUriKind; host: string };

const loopbackHosts = new Set(["127.0.0.1", "[::1]", "localhost"]);

const reverseDomainScheme = /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/;

const redirectUriKinds: readonly {
  kind: RedirectUriKind;
  accepts: (url: URL) => boolean;
  host: (url: URL) => string;
}[] = [
  {
    kind: "https",
    accepts: (url) => url.protocol === "https:",
    host: (url) => url.host,
  },
  {
    kind: "loopback",
    accepts: (url) =>
      url.protocol === "http:" && loopbackHosts.has(url.hostname),
    host: (url) => url.host,
  },
  {
    kind: "private-use",
    accepts: (url) => reverseDomainScheme.test(url.protocol),
    host: (url) => url.protocol.slice(0, -1),
  },
];

export function redirectTargetOf(value: string): RedirectTarget | null {
  if (value.includes("#") || !URL.canParse(value)) return null;
  const url = new URL(value);
  const rule = redirectUriKinds.find(({ accepts }) => accepts(url));
  return rule ? { kind: rule.kind, host: rule.host(url) } : null;
}

function loopbackHttpWithoutPort(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (
    url.href !== value ||
    url.protocol !== "http:" ||
    !loopbackHosts.has(url.hostname)
  ) {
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
