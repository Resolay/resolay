import { CopyButton } from "../ui/copy-button.tsx";

export const localRedirectWarning =
  "This redirect URI reaches any app on the person's device. Approve connections only from apps you trust.";
export function localRedirect(uri: string): boolean {
  if (!URL.canParse(uri)) return false;
  const { protocol, hostname } = new URL(uri);
  return (
    protocol.slice(0, -1).includes(".") ||
    (protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(hostname))
  );
}

export function Redirects({
  uris,
  publicClient,
  added = [],
}: {
  uris: string[];
  publicClient: boolean;
  added?: readonly string[];
}) {
  if (uris.length === 0) return null;
  return (
    <ul className="grid gap-1">
      {[...new Set(uris)].map((uri) => (
        <li key={uri} className="min-w-0">
          <code className="break-all text-xs">{uri}</code>
          {added.includes(uri) && (
            <span className="ml-2 text-xs font-semibold">New</span>
          )}
          {publicClient && localRedirect(uri) && (
            <p className="text-xs text-ink-muted">{localRedirectWarning}</p>
          )}
        </li>
      ))}
    </ul>
  );
}

export function ClientId({ id, url = false }: { id: string; url?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      <code className="break-all text-xs">{id}</code>
      <CopyButton
        label={url ? "Copy client ID URL" : "Copy client ID"}
        value={id}
      />
    </div>
  );
}

export function grantCount(
  { grants, people }: { grants: number; people: number },
  joiner = " of ",
) {
  return `${grants} ${grants === 1 ? "grant" : "grants"}${joiner}${people} ${people === 1 ? "person" : "people"}`;
}
