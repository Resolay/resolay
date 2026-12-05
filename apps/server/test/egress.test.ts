import fc from "fast-check";
import { describe, expect, test } from "vitest";
import {
  maxAttempts,
  nextAttemptDelaySeconds,
  retryDelaysSeconds,
} from "../src/events/dispatcher.ts";
import {
  destinationAllowed,
  hostOf,
  isPrivateAddress,
  parseEgressAllow,
} from "../src/events/egress.ts";
import { typeMatches } from "../src/events/matching.ts";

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
);

const publicIpv4 = ipv4(
  fc.constantFrom(1, 8, 9, 23, 34, 52, 104, 151, 185, 203),
);

describe("the outbound address rule", () => {
  const none = parseEgressAllow(undefined);

  test("every private, loopback, link-local, and shared IPv4 address is blocked, plain or IPv4-mapped", () => {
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
