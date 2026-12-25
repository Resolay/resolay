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
    const version = address.includes("%") ? 0 : isIP(address);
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

const optionalWhitespaceAround = /^[ \t]+|[ \t]+$/g;

const interfaceName = /^[A-Za-z0-9._-]{1,32}$/;

function withoutZone(text: string): string | null {
  const [address = "", ...zones] = text.split("%");
  if (zones.length === 0) return isIP(address) === 0 ? null : address;
  const [zone = ""] = zones;
  const scopedIPv6 =
    zones.length === 1 && interfaceName.test(zone) && isIP(address) === 6;
  return scopedIPv6 ? address : null;
}

function isTrusted(proxies: TrustedProxies, address: string): boolean {
  return proxies.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
}

export function sameNetwork(one: string, other: string): boolean {
  const address = one.replace(/^::ffff:(?=\d+\.)/i, "");
  const network = new BlockList();
  if (isIP(address) === 6) network.addSubnet(address, 64, "ipv6");
  else network.addAddress(address, "ipv4");
  return isTrusted(network, other);
}

export function clientAddress(
  proxies: TrustedProxies,
  peer: string | null,
  forwardedFor: string | undefined,
): string | null {
  const peerAddress = peer === null ? null : withoutZone(peer);
  if (peerAddress === null || !isTrusted(proxies, peerAddress)) {
    return peerAddress;
  }
  let lastTrusted = peerAddress;
  const hops = (forwardedFor ?? "")
    .split(",")
    .map((hop) => hop.replace(optionalWhitespaceAround, ""));
  for (const hop of hops.toReversed()) {
    const address = withoutZone(hop);
    if (address === null) return lastTrusted;
    if (!isTrusted(proxies, address)) return address;
    lastTrusted = address;
  }
  return lastTrusted;
}
