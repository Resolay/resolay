import dns, { type LookupAddress } from "node:dns";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import fc from "fast-check";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { checkedRequest } from "../src/events/checked-request.ts";
import {
  maxAttempts,
  maxInFlightPerReceiver,
  nextAttemptDelaySeconds,
  retryDelaysSeconds,
} from "../src/events/dispatcher.ts";
import {
  boundedLookup,
  destinationAllowed,
  hostOf,
  isPrivateAddress,
  lookupPlaces,
  parseEgressAllow,
  type ResolveName,
} from "../src/events/egress.ts";
import { typeMatches } from "../src/events/matching.ts";
import { urlAllowed } from "../src/http/routes/webhooks.ts";

const octet = fc.integer({ min: 0, max: 255 });
const ipv4 = (
  first: fc.Arbitrary<number>,
  second: fc.Arbitrary<number> = octet,
) => fc.tuple(first, second, octet, octet).map((parts) => parts.join("."));

const privateIpv4 = fc.oneof(
  ipv4(fc.constant(10)),
  ipv4(fc.constant(127)),
  ipv4(fc.constant(0)),
  ipv4(fc.constant(169), fc.constant(254)),
  ipv4(fc.constant(172), fc.integer({ min: 16, max: 31 })),
  ipv4(fc.constant(192), fc.constant(168)),
  ipv4(fc.constant(100), fc.integer({ min: 64, max: 127 })),
  octet.map((last) => `192.0.0.${last}`),
  ipv4(fc.constant(198), fc.integer({ min: 18, max: 19 })),
  ipv4(fc.integer({ min: 224, max: 255 })),
);

const publicIpv4 = ipv4(
  fc.constantFrom(1, 8, 9, 23, 34, 52, 104, 151, 185, 203),
);

describe("the outbound address rule", () => {
  const none = parseEgressAllow(undefined);

  test("every private, loopback, link-local, shared, reserved, and multicast IPv4 address is blocked, plain or IPv4-mapped", () => {
    fc.assert(
      fc.property(privateIpv4, (address) => {
        expect(isPrivateAddress(address)).toBe(true);
        expect(isPrivateAddress(`::ffff:${address}`)).toBe(true);
        const hexMapped = hostOf(new URL(`http://[::ffff:${address}]/`));
        expect(isPrivateAddress(hexMapped)).toBe(true);
        expect(destinationAllowed(none, "example.com", address)).toBe(false);
      }),
    );
  });

  test("public IPv4 addresses pass", () => {
    fc.assert(
      fc.property(publicIpv4, (address) => {
        expect(destinationAllowed(none, "example.com", address)).toBe(true);
      }),
    );
  });

  test("IPv6 loopback, unspecified, unique-local, and link-local addresses are blocked", () => {
    for (const address of ["::1", "::", "fc00::1", "fd12:3456::1", "fe80::1"]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    expect(isPrivateAddress("2606:4700::1111")).toBe(false);
  });

  test("the outbound rule refuses reserved, multicast, NAT64, 6to4, Teredo, IPv4-translated and IPv4-compatible addresses", () => {
    for (const address of [
      "192.0.0.1",
      "198.18.0.1",
      "198.19.255.254",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
      "::ffff:255.255.255.255",
      "::7f00:1",
      "::a9fe:a9fe",
      "::808:808",
      "64:ff9b::7f00:1",
      "64:ff9b::808:808",
      "64:ff9b:1::a00:1",
      "2002:7f00:1::1",
      "2001::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "2001:1::1",
      "2001:1ff:ffff::1",
      "::ffff:0:7f00:1",
      "ff02::1",
      "ff05::1:3",
      "fec0::1",
      "fe80::1%eth0",
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
      expect(destinationAllowed(none, "example.test", address), address).toBe(
        false,
      );
    }
    for (const address of [
      "192.0.1.1",
      "198.17.255.255",
      "198.20.0.1",
      "223.255.255.254",
      "2001:4860:4860::8888",
      "2001:200::1",
      "2003::1",
      "64:ff9a::1",
    ]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  test("a string that is not an IP address in canonical notation counts as private", () => {
    for (const address of [
      "0177.0.0.1",
      "2130706433",
      "0x7f000001",
      "127.1",
      "example.test",
      "",
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
      expect(destinationAllowed(none, "example.test", address), address).toBe(
        false,
      );
    }
  });

  test("a URL host in octal, decimal, hex, or short IPv4 notation is checked as the address it means", () => {
    for (const host of ["0177.0.0.1", "2130706433", "0x7f000001", "127.1"]) {
      const address = hostOf(new URL(`https://${host}/`));
      expect(address).toBe("127.0.0.1");
      expect(isPrivateAddress(address)).toBe(true);
    }
  });

  test("a listed IP, CIDR, hostname, or suffix lets a private destination through", () => {
    const allow = parseEgressAllow(
      " ci.example.test, 10.0.5.0/24 ,fd00:1::/64,192.168.1.7, *.internal",
    );
    expect(destinationAllowed(allow, "x", "10.0.5.200")).toBe(true);
    expect(destinationAllowed(allow, "x", "10.0.6.1")).toBe(false);
    expect(destinationAllowed(allow, "x", "fd00:1::9")).toBe(true);
    expect(destinationAllowed(allow, "x", "192.168.1.7")).toBe(true);
    expect(destinationAllowed(allow, "CI.EXAMPLE.test", "10.9.9.9")).toBe(true);
    expect(destinationAllowed(allow, "a.b.internal", "10.9.9.9")).toBe(true);
    expect(destinationAllowed(allow, "internal", "10.9.9.9")).toBe(false);
  });

  test("an entry that does not parse is refused and named", () => {
    for (const entry of ["10.0.0.0/33", "bad host", "10.0.0.0/8/1", "*."]) {
      expect(() => parseEgressAllow(`ci.example.test,${entry}`)).toThrow(entry);
    }
  });
});

function heldNames() {
  const open = new Map<string, Parameters<ResolveName>[2]>();
  const asked: string[] = [];
  const starts = new Map<string, PromiseWithResolvers<void>>();
  const start = (hostname: string) => {
    const known = starts.get(hostname) ?? Promise.withResolvers<void>();
    starts.set(hostname, known);
    return known;
  };
  const end = (
    hostname: string,
    error: NodeJS.ErrnoException | null,
    addresses: LookupAddress[],
  ) => {
    const callback = open.get(hostname);
    open.delete(hostname);
    callback?.(error, addresses);
  };
  const names = {
    asked,
    mostOpen: 0,
    openedTwice: false,
    resolveName: ((hostname, _options, callback) => {
      names.openedTwice ||= open.has(hostname);
      asked.push(hostname);
      open.set(hostname, callback);
      names.mostOpen = Math.max(names.mostOpen, open.size);
      start(hostname).resolve();
    }) satisfies ResolveName,
    started: (hostname: string) => start(hostname).promise,
    answer: (hostname: string, address: string) =>
      end(hostname, null, [{ address, family: 4 }]),
    fail: (hostname: string) =>
      end(hostname, Object.assign(new Error(), { code: "ENOTFOUND" }), []),
    failAll: () => {
      for (const hostname of [...open.keys()]) names.fail(hostname);
    },
  };
  return names;
}

function holdDnsLookups() {
  const names = heldNames();
  const stub = vi
    .spyOn(dns, "lookup")
    .mockImplementation(names.resolveName as typeof dns.lookup);
  syncBuiltinESMExports();
  onTestFinished(() => {
    names.failAll();
    stub.mockRestore();
    syncBuiltinESMExports();
  });
  return names;
}

function fakeDeadlines() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

const found = (address: string) => ({
  error: null,
  addresses: [{ address, family: 4 }],
});
const timedOut = { error: { message: "timeout" }, addresses: [] };

describe("name lookups for outbound requests", () => {
  const none = parseEgressAllow(undefined);

  test("the deliveries one receiver has in flight share one lookup, another name is looked up beside it, and a later request looks the name up again", async () => {
    const names = heldNames();
    const lookup = boundedLookup(names.resolveName, 2);
    const deliveries = Array.from({ length: maxInFlightPerReceiver }, () =>
      lookup("silent.example.test", 15_000),
    );
    const other = lookup("other.example.test", 15_000);
    expect(names.asked).toEqual(["silent.example.test", "other.example.test"]);

    names.answer("other.example.test", "203.0.113.7");
    expect(await other).toEqual(found("203.0.113.7"));

    names.answer("silent.example.test", "203.0.113.8");
    expect(await Promise.all(deliveries)).toEqual(
      deliveries.map(() => found("203.0.113.8")),
    );

    const later = lookup("silent.example.test", 15_000);
    expect(names.asked).toHaveLength(3);
    names.answer("silent.example.test", "203.0.113.9");
    expect(await later).toEqual(found("203.0.113.9"));
  });

  test("no more lookups run at once than there are places, however many names are asked for, and each name gets its own answer", async () => {
    const names = heldNames();
    const lookup = boundedLookup(names.resolveName, 2);
    const hostnames = Array.from(
      { length: 12 },
      (_, index) => `name-${index}.example.test`,
    );
    const waits = hostnames.map((hostname) => lookup(hostname, 15_000));
    expect(names.asked).toEqual(hostnames.slice(0, 2));

    for (const [index, hostname] of hostnames.entries()) {
      await names.started(hostname);
      if (index % 2 === 0) {
        names.fail(hostname);
        expect((await waits[index])?.error?.code).toBe("ENOTFOUND");
      } else {
        names.answer(hostname, `203.0.113.${index}`);
        expect(await waits[index]).toEqual(found(`203.0.113.${index}`));
      }
    }
    expect(names.asked).toEqual(hostnames);
    expect(names.mostOpen).toBe(2);
    expect(names.openedTwice).toBe(false);
  });

  test("a wait ends at its deadline, a name that waited for a place is never looked up, and a silent name keeps one place until its lookup ends", async () => {
    fakeDeadlines();
    const names = heldNames();
    const lookup = boundedLookup(names.resolveName, 1);
    const silent = lookup("silent.example.test", 2_000);
    const gaveUp = lookup("gave-up.example.test", 1_000);
    const patient = lookup("patient.example.test", 15_000);

    vi.advanceTimersByTime(999);
    expect(await Promise.race([gaveUp, "still waiting"])).toBe("still waiting");
    vi.advanceTimersByTime(1);
    expect(await gaveUp).toMatchObject(timedOut);

    vi.advanceTimersByTime(1_000);
    expect(await silent).toMatchObject(timedOut);
    const joined = lookup("silent.example.test", 1_000);
    expect(names.asked).toEqual(["silent.example.test"]);

    names.answer("silent.example.test", "203.0.113.7");
    expect(await joined).toEqual(found("203.0.113.7"));
    await names.started("patient.example.test");
    expect(names.asked).toEqual([
      "silent.example.test",
      "patient.example.test",
    ]);
    names.answer("patient.example.test", "203.0.113.8");
    expect(await patient).toEqual(found("203.0.113.8"));
  });

  test("saving an address waits ten seconds for its name and then answers as for a name that does not resolve, and an IP address waits for no lookup", async () => {
    fakeDeadlines();
    const names = holdDnsLookups();
    const saving = ["a", "b", "c"].map((name) =>
      urlAllowed(none, `https://${name}.example.test/hook`),
    );
    expect(names.asked[0]).toBe("a.example.test");

    expect(await urlAllowed(none, "https://203.0.113.7/hook")).toBe(true);
    expect(await urlAllowed(none, "https://10.0.0.1/hook")).toBe(false);

    vi.advanceTimersByTime(9_999);
    expect(await Promise.race([saving[0], "still waiting"])).toBe(
      "still waiting",
    );
    vi.advanceTimersByTime(1);
    expect(await Promise.all(saving)).toEqual([false, false, false]);
  });

  test("a request whose name waits for a place fails at its own deadline with a timeout, and its name is not looked up afterwards", async () => {
    fakeDeadlines();
    const names = holdDnsLookups();
    const saving = ["a", "b", "c"].map((name) =>
      urlAllowed(none, `https://${name}.example.test/hook`),
    );
    const request = checkedRequest(
      new URL("https://late.example.test/hook"),
      { method: "POST", headers: {}, body: "" },
      none,
      { timeoutMs: 1_000, maxResponseBytes: 0, responseBody: "preview" },
    );

    vi.advanceTimersByTime(1_000);
    expect(await request).toEqual({ kind: "failed", error: "timeout" });

    for (const name of ["a", "b", "c"]) {
      await names.started(`${name}.example.test`);
      names.fail(`${name}.example.test`);
    }
    expect(await Promise.all(saving)).toEqual([false, false, false]);
    const next = urlAllowed(none, "https://next.example.test/hook");
    await Promise.race([
      names.started("next.example.test"),
      names.started("late.example.test"),
    ]);
    expect(names.asked).not.toContain("late.example.test");
    names.answer("next.example.test", "203.0.113.7");
    expect(await next).toBe(true);
  });

  test("the lookups never take every place the thread pool has for them, and the image's pool leaves room for a second name", () => {
    const places = (threads: number) =>
      Math.floor((threads + 1) / 2) - lookupPlaces(String(threads));
    for (let threads = 3; threads <= 1024; threads += 1) {
      expect(places(threads), String(threads)).toBeGreaterThanOrEqual(1);
    }
    expect(lookupPlaces(undefined)).toBe(1);
    expect(lookupPlaces("not a number")).toBe(1);
    expect(lookupPlaces("-8")).toBe(1);
    expect(lookupPlaces("4096")).toBe(3);

    const dockerfile = readFileSync(
      new URL("../../../docker/Dockerfile", import.meta.url),
      "utf8",
    );
    const [, imagePool] =
      /^ENV UV_THREADPOOL_SIZE=(\d+)$/m.exec(dockerfile) ?? [];
    expect(lookupPlaces(imagePool)).toBeGreaterThanOrEqual(2);
  });
});

describe("retry schedule", () => {
  test("ten attempts across about three days, each delay within ±20% of the schedule", () => {
    expect(maxAttempts).toBe(10);
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: maxAttempts - 1 }),
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        (attemptsMade, random) => {
          const base = retryDelaysSeconds[attemptsMade - 1] ?? Number.NaN;
          const delay = nextAttemptDelaySeconds(attemptsMade, () => random);
          expect(delay).toBeGreaterThanOrEqual(base * 0.8);
          expect(delay).toBeLessThanOrEqual(base * 1.2);
        },
      ),
    );
    expect(nextAttemptDelaySeconds(maxAttempts, Math.random)).toBeNull();
    const total = retryDelaysSeconds.reduce<number>(
      (sum, delay) => sum + delay,
      0,
    );
    expect(total / 86400).toBeGreaterThan(3);
    expect(total / 86400).toBeLessThan(3.2);
  });
});

describe("event type patterns", () => {
  test("an empty list or * matches everything, a.* matches that family only", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z_]{1,8}$/),
        fc.stringMatching(/^[a-z_]{1,8}$/),
        fc.stringMatching(/^[a-z_]{1,8}$/),
        (family, name, other) => {
          const type = `${family}.${name}`;
          expect(typeMatches([], type)).toBe(true);
          expect(typeMatches(["*"], type)).toBe(true);
          expect(typeMatches([`${family}.*`], type)).toBe(true);
          expect(typeMatches([type], type)).toBe(true);
          fc.pre(other !== family);
          expect(typeMatches([`${other}.*`], type)).toBe(false);
        },
      ),
    );
  });
});
