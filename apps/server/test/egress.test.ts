import dns, { type LookupAddress } from "node:dns";
import { Resolver } from "node:dns/promises";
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
  NameTimeoutError,
  parseEgressAllow,
  type ResolveName,
} from "../src/events/egress.ts";
import { typeMatches } from "../src/events/matching.ts";
import { urlAllowed } from "../src/http/routes/webhooks.ts";
import { appFor, send } from "./client.ts";
import { setUpWorkspace } from "./fixtures.ts";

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
    resolveName: ((hostname, _options, callback) => {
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
  const lookup = dns.lookup;
  const stub = vi.spyOn(dns, "lookup").mockImplementation(((
    ...asked: Parameters<ResolveName>
  ) => {
    if (asked[0] === "localhost") lookup(...asked);
    else names.resolveName(...asked);
  }) as typeof lookup);
  syncBuiltinESMExports();
  const sorted = (["resolve4", "resolve6"] as const).map((question) =>
    vi
      .spyOn(Resolver.prototype, question)
      .mockImplementation((hostname: string) =>
        hostname.startsWith("silent")
          ? Promise.reject(Object.assign(new Error(), { code: "ETIMEOUT" }))
          : question === "resolve4"
            ? Promise.resolve(["203.0.113.7"])
            : Promise.reject(Object.assign(new Error(), { code: "ENODATA" })),
      ),
  );
  onTestFinished(() => {
    names.failAll();
    for (const question of sorted) question.mockRestore();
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

const found = (address: string) => [null, [{ address, family: 4 }]];
const timedOut = [{ message: "timeout" }, []];

describe("name lookups for outbound requests", () => {
  const none = parseEgressAllow(undefined);

  test("the deliveries one receiver has in flight share one lookup, another name is looked up beside it, and a later request looks the name up again", async () => {
    const names = heldNames();
    const lookup = boundedLookup(names.resolveName, 2);
    const deliveries = Array.from({ length: maxInFlightPerReceiver }, () =>
      lookup("slow.example.test", 15_000),
    );
    const other = lookup("other.example.test", 15_000);
    expect(names.asked).toEqual(["slow.example.test", "other.example.test"]);

    names.answer("other.example.test", "203.0.113.7");
    expect(await other).toEqual(found("203.0.113.7"));

    names.answer("slow.example.test", "203.0.113.8");
    expect(await Promise.all(deliveries)).toEqual(
      deliveries.map(() => found("203.0.113.8")),
    );

    const later = lookup("slow.example.test", 15_000);
    expect(names.asked).toHaveLength(3);
    names.answer("slow.example.test", "203.0.113.9");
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
        expect((await waits[index])?.[0]?.code).toBe("ENOTFOUND");
      } else {
        names.answer(hostname, `203.0.113.${index}`);
        expect(await waits[index]).toEqual(found(`203.0.113.${index}`));
      }
    }
    expect(names.asked).toEqual(hostnames);
    expect(names.mostOpen).toBe(2);
  });

  test("a wait ends at its deadline, a name that waited for a place is never looked up, and a slow name keeps one place until its lookup ends", async () => {
    fakeDeadlines();
    const names = heldNames();
    const lookup = boundedLookup(names.resolveName, 1);
    const slow = lookup("slow.example.test", 2_000);
    const gaveUp = lookup("gave-up.example.test", 1_000);
    const patient = lookup("patient.example.test", 15_000);

    await vi.advanceTimersByTimeAsync(999);
    expect(await Promise.race([gaveUp, "still waiting"])).toBe("still waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(await gaveUp).toMatchObject(timedOut);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await slow).toMatchObject(timedOut);
    const joined = lookup("slow.example.test", 1_000);
    expect(names.asked).toEqual(["slow.example.test"]);

    names.answer("slow.example.test", "203.0.113.7");
    expect(await joined).toEqual(found("203.0.113.7"));
    await names.started("patient.example.test");
    expect(names.asked).toEqual(["slow.example.test", "patient.example.test"]);
    names.answer("patient.example.test", "203.0.113.8");
    expect(await patient).toEqual(found("203.0.113.8"));
  });

  test("a name whose deadline passed while its timer is late starts no lookup when a place frees", async () => {
    fakeDeadlines();
    const clock = vi.spyOn(performance, "now");
    onTestFinished(() => clock.mockRestore());
    const names = heldNames();
    const lookup = boundedLookup(names.resolveName, 1);
    const first = lookup("first.example.test", 15_000);
    const late = lookup("late.example.test", 1_000);

    clock.mockReturnValue(performance.now() + 1_000);
    names.answer("first.example.test", "203.0.113.7");
    expect(await first).toEqual(found("203.0.113.7"));
    expect(
      await Promise.race([
        late,
        names.started("late.example.test").then(() => "looked up"),
      ]),
    ).toMatchObject(timedOut);
    expect(names.asked).toEqual(["first.example.test"]);
  });

  test("a name whose name server is silent uses only the place of silent names: a name with an answer and an IP address do not wait for it, and a second silent name fails at its own deadline without a lookup", async () => {
    fakeDeadlines();
    const names = holdDnsLookups();
    const saving = urlAllowed(none, "https://silent-a.example.test/hook");
    await names.started("silent-a.example.test");
    const request = checkedRequest(
      new URL("https://silent-b.example.test/hook"),
      { method: "POST", headers: {}, body: "" },
      none,
      { timeoutMs: 1_000, maxResponseBytes: 0, responseBody: "preview" },
    );

    const answered = urlAllowed(none, "https://answered.example.test/hook");
    await names.started("answered.example.test");
    names.answer("answered.example.test", "203.0.113.7");
    expect(await answered).toBe(true);
    expect(
      await Promise.race([
        urlAllowed(none, "https://203.0.113.7/hook"),
        names.started("203.0.113.7").then(() => "looked up"),
      ]),
    ).toBe(true);
    expect(await urlAllowed(none, "https://10.0.0.1/hook")).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await request).toEqual({ kind: "failed", error: "timeout" });

    const settled = saving.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await Promise.race([settled, "still waiting"])).toBe(
      "still waiting",
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await settled).toBeInstanceOf(NameTimeoutError);

    names.fail("silent-a.example.test");
    const next = urlAllowed(none, "https://silent-c.example.test/hook");
    await names.started("silent-c.example.test");
    expect(names.asked).toEqual([
      "silent-a.example.test",
      "answered.example.test",
      "silent-c.example.test",
    ]);
    names.fail("silent-c.example.test");
    expect(await next).toBe(false);
  });

  test("saving a URL whose name does not resolve within ten seconds answers 422 with the text that the name did not resolve in time, and stores nothing", async () => {
    const workspace = await setUpWorkspace();
    const app = appFor(workspace, { egressAllow: none });
    fakeDeadlines();
    const names = holdDnsLookups();
    const saving = send(app, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: { url: "https://silent.example.test/hook" },
    });
    await names.started("silent.example.test");
    await vi.advanceTimersByTimeAsync(10_000);

    const refused = await saving;
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:egress-blocked",
      detail: "The name in the URL did not resolve in time.",
    });
    const { rows } = await workspace.pool.query(
      "SELECT count(*)::int AS webhooks FROM webhook_subscription",
    );
    expect(rows).toEqual([{ webhooks: 0 }]);
  });

  test("the lookups leave one place of the thread pool free from five threads on, and the image's pool gives names with an answer two places beside the place of silent names", () => {
    for (let threads = 5; threads <= 1024; threads += 1) {
      const taken = lookupPlaces(String(threads)) + 1;
      expect(
        Math.floor((threads + 1) / 2) - taken,
        String(threads),
      ).toBeGreaterThanOrEqual(1);
    }
    for (const size of [undefined, "4", "3", "not a number", "-8"]) {
      expect(lookupPlaces(size), String(size)).toBe(1);
    }

    const dockerfile = readFileSync(
      new URL("../../../docker/Dockerfile", import.meta.url),
      "utf8",
    );
    const [, imagePool] =
      /^ENV UV_THREADPOOL_SIZE=(\d+)$/m.exec(dockerfile) ?? [];
    expect(lookupPlaces(imagePool)).toBe(2);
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
