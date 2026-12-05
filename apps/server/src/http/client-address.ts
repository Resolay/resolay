import { BlockList, isIP } from "node:net";

export type TrustedProxies = BlockList;

export function parseTrustedProxies(value: string | undefined): TrustedProxies {
  const proxies = new BlockList();
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  for (const entry of entries) {
    const [address = "", prefix, ...extra] = entry.split("/");
    const version = isIP(address);
    const family = version === 4 ? "ipv4" : "ipv6";
    const maxBits = version === 4 ? 32 : 128;
    if (version !== 0 && prefix === undefined) {
      proxies.addAddress(address, family);
    } else if (
      version !== 0 &&
      extra.length === 0 &&
      /^\d+$/.test(prefix ?? "") &&
      Number(prefix) <= maxBits
    ) {
      proxies.addSubnet(address, Number(prefix), family);
    } else {
      throw new Error(`RESOLAY_TRUSTED_PROXIES: invalid entry "${entry}"`);
    }
  }
  return proxies;
}

function isTrusted(proxies: TrustedProxies, address: string): boolean {
  const version = isIP(address);
  return (
    version !== 0 && proxies.check(address, version === 4 ? "ipv4" : "ipv6")
  );
}

export function clientAddress(
  proxies: TrustedProxies,
  peer: string | null,
  forwardedFor: string | undefined,
): string | null {
  if (peer === null || !isTrusted(proxies, peer) || !forwardedFor) return peer;
  const hops = forwardedFor
    .split(",")
    .map((hop) => hop.trim())
    .filter((hop) => isIP(hop) !== 0);
  for (const hop of hops.toReversed()) {
    if (!isTrusted(proxies, hop)) return hop;
  }
  return hops[0] ?? peer;
}
