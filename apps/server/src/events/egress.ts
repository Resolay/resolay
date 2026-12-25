import { AsyncLocalStorage } from "node:async_hooks";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { Resolver } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";

export type EgressAllowList = {
  addresses: BlockList;
  hostnames: ReadonlySet<string>;
  suffixes: readonly string[];
};

export class EgressConfigError extends Error {}

const privateRanges: readonly [string, number, "ipv4" | "ipv6"][] = [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["224.0.0.0", 4, "ipv4"],
  ["240.0.0.0", 4, "ipv4"],
  ["::", 96, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["64:ff9b:1::", 48, "ipv6"],
  ["::ffff:0:0:0", 96, "ipv6"],
  ["2001::", 23, "ipv6"],
  ["2002::", 16, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["fec0::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
];

const blockedAddresses = new BlockList();
for (const [network, prefix, family] of privateRanges) {
  blockedAddresses.addSubnet(network, prefix, family);
}

const hostnamePattern =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function family(address: string): "ipv4" | "ipv6" {
  return isIP(address) === 4 ? "ipv4" : "ipv6";
}

export function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

export function parseEgressAllow(value: string | undefined): EgressAllowList {
  const addresses = new BlockList();
  const hostnames = new Set<string>();
  const suffixes: string[] = [];
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  for (const entry of entries) {
    const [network = "", prefix, ...extra] = entry.split("/");
    const ipVersion = isIP(network);
    const maxBits = ipVersion === 4 ? 32 : 128;
    if (ipVersion !== 0 && prefix === undefined) {
      addresses.addAddress(network, family(network));
    } else if (
      ipVersion !== 0 &&
      extra.length === 0 &&
      /^\d+$/.test(prefix ?? "") &&
      Number(prefix) <= maxBits
    ) {
      addresses.addSubnet(network, Number(prefix), family(network));
    } else if (
      entry.startsWith("*.") &&
      hostnamePattern.test(entry.slice(2).toLowerCase())
    ) {
      suffixes.push(entry.slice(1).toLowerCase());
    } else if (hostnamePattern.test(entry.toLowerCase())) {
      hostnames.add(entry.toLowerCase());
    } else {
      throw new EgressConfigError(
        `RESOLAY_EGRESS_ALLOW: invalid entry "${entry}"`,
      );
    }
  }
  return { addresses, hostnames, suffixes };
}

export function isPrivateAddress(address: string): boolean {
  return (
    isIP(address) === 0 || blockedAddresses.check(address, family(address))
  );
}

export function hostnameAllowed(
  allow: EgressAllowList,
  hostname: string,
): boolean {
  const name = hostname.toLowerCase();
  return (
    allow.hostnames.has(name) ||
    allow.suffixes.some((suffix) => name.endsWith(suffix))
  );
}

export function explicitlyAllowed(
  allow: EgressAllowList,
  host: string,
): boolean {
  return isIP(host) === 0
    ? hostnameAllowed(allow, host)
    : allow.addresses.check(host, family(host));
}

export function schemeAllowed(allow: EgressAllowList, url: URL): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && explicitlyAllowed(allow, hostOf(url)))
  );
}

export function destinationAllowed(
  allow: EgressAllowList,
  hostname: string,
  address: string,
): boolean {
  return (
    !isPrivateAddress(address) ||
    allow.addresses.check(address, family(address)) ||
    hostnameAllowed(allow, hostname)
  );
}

export class EgressBlockedError extends Error {
  readonly code = "egress-blocked";
}

type Answered = (
  error: NodeJS.ErrnoException | null,
  addresses: LookupAddress[],
) => void;
export type ResolveName = (
  hostname: string,
  options: { all: true },
  callback: Answered,
) => void;
type NameAnswer = Parameters<Answered>;
type RunningLookup = {
  answer: Promise<NameAnswer>;
  person: string | undefined;
};

export const personAsking = new AsyncLocalStorage<string | undefined>();

export class NameTimeoutError extends Error {}

export function boundedLookup(resolveName: ResolveName, places: number) {
  const running = new Map<string, RunningLookup>();
  const mustWait = (hostname: string, person: string | undefined) =>
    !running.has(hostname) &&
    (running.size >= places ||
      (person !== undefined &&
        running.values().some((lookup) => lookup.person === person)));
  return async (
    hostname: string,
    timeoutMs: number,
    person?: string,
  ): Promise<NameAnswer> => {
    const late: NameAnswer = [new NameTimeoutError("timeout"), []];
    const expires = performance.now() + timeoutMs;
    const deadline = Promise.withResolvers<NameAnswer>();
    const timer = setTimeout(deadline.resolve, timeoutMs, late);
    try {
      while (mustWait(hostname, person)) {
        const ended = await Promise.race([
          deadline.promise,
          ...running.values().map((lookup) => lookup.answer),
        ]);
        if (ended === late) return late;
      }
      let lookup = running.get(hostname);
      if (!lookup) {
        if (performance.now() >= expires) return late;
        const answer = Promise.withResolvers<NameAnswer>();
        lookup = { answer: answer.promise, person };
        running.set(hostname, lookup);
        resolveName(hostname, { all: true }, (error, addresses) => {
          running.delete(hostname);
          answer.resolve([error, addresses]);
        });
      }
      return await Promise.race([deadline.promise, lookup.answer]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export function lookupPlaces(threadPoolSize: string | undefined): number {
  const threads = Number.parseInt(threadPoolSize ?? "", 10) || 4;
  return Math.max(1, Math.min(3, Math.floor((threads + 1) / 2) - 2));
}

const slowLookupMs = 1_000;
const slowNameLifetimeMs = 10 * 60 * 1000;
const slowNamesKept = 1_000;
const slowUntil = new Map<string, number>();

const resolveName: ResolveName = (hostname, options, callback) => {
  const began = performance.now();
  dnsLookup(hostname, options, (error, addresses) => {
    const ended = performance.now();
    if (ended - began >= slowLookupMs) {
      slowUntil.delete(hostname);
      const [oldest] = slowUntil.keys();
      if (oldest !== undefined && slowUntil.size >= slowNamesKept) {
        slowUntil.delete(oldest);
      }
      slowUntil.set(hostname, ended + slowNameLifetimeMs);
    }
    callback(error, addresses);
  });
};
const lookupAnswered = boundedLookup(
  resolveName,
  lookupPlaces(process.env.UV_THREADPOOL_SIZE),
);
const lookupSilent = boundedLookup(resolveName, 1);
const nameServer = new Resolver({ timeout: 1_000, tries: 1 });
const saveLookupTimeoutMs = 10_000;

async function lookupName(
  hostname: string,
  timeoutMs: number,
): Promise<NameAnswer> {
  const began = performance.now();
  const asked = await Promise.allSettled([
    nameServer.resolve4(hostname),
    nameServer.resolve6(hostname),
  ]);
  const silent =
    performance.now() < (slowUntil.get(hostname) ?? 0) ||
    asked.some(
      (answer) =>
        answer.status === "rejected" && answer.reason.code === "ETIMEOUT",
    );
  return (silent ? lookupSilent : lookupAnswered)(
    hostname,
    timeoutMs - (performance.now() - began),
    personAsking.getStore(),
  );
}

export function checkedLookup(
  allow: EgressAllowList,
  timeoutMs: number,
): LookupFunction {
  return (hostname, options, callback) => {
    void lookupName(hostname, timeoutMs).then(([error, addresses]) => {
      if (error) return callback(error, []);
      const [first] = addresses;
      const blocked = addresses.find(
        (entry) => !destinationAllowed(allow, hostname, entry.address),
      );
      if (blocked || !first) {
        return callback(
          new EgressBlockedError(
            `${hostname} resolves to ${blocked?.address ?? "nothing"}`,
          ),
          [],
        );
      }
      if (options.all) return callback(null, addresses);
      callback(null, first.address, first.family);
    });
  };
}

export function resolveAllowed(
  allow: EgressAllowList,
  host: string,
): Promise<boolean> {
  if (isIP(host) !== 0) {
    return Promise.resolve(destinationAllowed(allow, host, host));
  }
  return new Promise((resolve, reject) => {
    checkedLookup(allow, saveLookupTimeoutMs)(host, { all: true }, (error) =>
      error instanceof NameTimeoutError
        ? reject(error)
        : resolve(error === null),
    );
  });
}
