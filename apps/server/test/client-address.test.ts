import { describe, expect, test } from "vitest";
import {
  clientAddress,
  parseTrustedProxies,
} from "../src/http/client-address.ts";

describe("the client address", () => {
  const proxies = parseTrustedProxies("10.0.0.0/8, 192.168.1.5");

  test("an untrusted peer is the client, whatever X-Forwarded-For says", () => {
    expect(clientAddress(proxies, "203.0.113.9", "1.2.3.4")).toBe(
      "203.0.113.9",
    );
  });

  test("behind trusted proxies the client is the rightmost untrusted hop", () => {
    expect(
      clientAddress(proxies, "10.0.0.2", "6.6.6.6, 198.51.100.7, 192.168.1.5"),
    ).toBe("198.51.100.7");
  });

  test("a trusted peer without X-Forwarded-For is the client", () => {
    expect(clientAddress(proxies, "10.0.0.2", undefined)).toBe("10.0.0.2");
  });

  test("without trusted proxies X-Forwarded-For is ignored", () => {
    expect(
      clientAddress(parseTrustedProxies(undefined), "10.0.0.2", "1.2.3.4"),
    ).toBe("10.0.0.2");
  });

  test.each(["unknown", "198.51.100.7:54321", "[2001:db8::1]", ""])(
    "a hop that is not a bare address (%j) stops the walk at the last trusted hop, so entries to its left are never used",
    (hop) => {
      expect(
        clientAddress(proxies, "10.0.0.2", `6.6.6.6, ${hop}, 192.168.1.5`),
      ).toBe("192.168.1.5");
      expect(clientAddress(proxies, "10.0.0.2", `6.6.6.6, ${hop}`)).toBe(
        "10.0.0.2",
      );
    },
  );

  test.each([
    "10.0.0.5 ",
    " 10.0.0.5",
    "fe80::1%eth0 ",
    "10.0.0.5 ",
    "10.0.0.5\n",
    "﻿10.0.0.5",
  ])(
    "a trusted proxy's address with whitespace other than a space or a tab around it (%j) is malformed, so the walk stops there and never reaches the entry to its left",
    (hop) => {
      const trusted = parseTrustedProxies("10.0.0.0/8, fe80::/10");
      expect(clientAddress(trusted, "10.0.0.2", `6.6.6.6, ${hop}`)).toBe(
        "10.0.0.2",
      );
    },
  );

  test("spaces and tabs around a hop are optional whitespace, so the hop still counts", () => {
    expect(
      clientAddress(proxies, "10.0.0.2", "6.6.6.6 ,\t 192.168.1.5 \t"),
    ).toBe("6.6.6.6");
  });

  test("when every hop is a trusted proxy, the client is the leftmost of them", () => {
    expect(clientAddress(proxies, "10.0.0.2", "10.0.0.9, 192.168.1.5")).toBe(
      "10.0.0.9",
    );
  });

  test("an IPv6 zone ID is dropped from the peer and from a forwarded hop", () => {
    expect(clientAddress(proxies, "fe80::1%eth0", undefined)).toBe("fe80::1");
    expect(clientAddress(proxies, "10.0.0.2", "fe80::2%eth0")).toBe("fe80::2");
  });

  test.each([
    "192.168.1.5%x",
    "198.51.100.7%eth0",
    "fe80::1%",
    "fe80::1%eth0%eth1",
    "%eth0",
  ])(
    "a hop with a %% that is not one IPv6 address and one zone (%j) is not an address: it is never taken for a trusted proxy or a client, and the walk stops there",
    (hop) => {
      expect(clientAddress(proxies, "10.0.0.2", `6.6.6.6, ${hop}`)).toBe(
        "10.0.0.2",
      );
      expect(
        clientAddress(proxies, "10.0.0.2", `6.6.6.6, ${hop}, 192.168.1.5`),
      ).toBe("192.168.1.5");
    },
  );

  test.each([
    "10.0.0.2%x",
    "203.0.113.9%eth0",
    "fe80::1%",
    "fe80::1%eth0%eth1",
  ])(
    "a peer with a %% that is not one IPv6 address and one zone (%j) has no address and is never a trusted proxy",
    (peer) => {
      expect(clientAddress(proxies, peer, "1.2.3.4")).toBeNull();
    },
  );

  test.each(["10.0.0.2%x", "fe80::1%", "fe80::1%eth0%eth1"])(
    "a trusted proxy entry with a %% (%j) is refused and named",
    (entry) => {
      expect(() => parseTrustedProxies(entry)).toThrow(entry);
    },
  );

  describe("with a trusted IPv6 proxy", () => {
    const withIPv6Proxy = parseTrustedProxies("10.0.0.0/8, fe80::/10");

    test.each([
      "fe80::1%eth 0",
      "fe80::1%[eth0]",
      "fe80::1%eth0/64",
      "fe80::1%%eth0",
      "fe80::1%eth0;x",
      "fe80::1%eth0\tx",
      "fe80::1%é",
      `fe80::1%${"a".repeat(33)}`,
    ])(
      "a trusted IPv6 hop whose zone is not an interface name (%j) is malformed, so the walk stops there and never reaches the entry to its left",
      (hop) => {
        expect(
          clientAddress(withIPv6Proxy, "10.0.0.2", `6.6.6.6, ${hop}`),
        ).toBe("10.0.0.2");
      },
    );

    test.each([
      "fe80::1%eth0",
      "fe80::1%3",
      "fe80::1%en0.100",
      "fe80::1%wlan-0_1",
    ])(
      "a trusted IPv6 hop with an interface name or index as its zone (%j) is a proxy, and the walk goes on to the client",
      (hop) => {
        expect(
          clientAddress(withIPv6Proxy, "10.0.0.2", `6.6.6.6, ${hop}`),
        ).toBe("6.6.6.6");
      },
    );

    test("a zone with a comma splits into two entries, and the walk stops at the one that is not an address", () => {
      expect(
        clientAddress(withIPv6Proxy, "10.0.0.2", "6.6.6.6, fe80::1%eth0,x"),
      ).toBe("10.0.0.2");
    });
  });

  test("a trusted proxy entry with an IPv6 zone ID is refused and named", () => {
    expect(() => parseTrustedProxies("fe80::1%eth0")).toThrow("fe80::1%eth0");
    expect(() => parseTrustedProxies("fe80::%eth0/64")).toThrow(
      "fe80::%eth0/64",
    );
  });

  test("an entry that does not parse is refused and named", () => {
    expect(() => parseTrustedProxies("10.0.0.0/40")).toThrow("10.0.0.0/40");
    expect(() => parseTrustedProxies("proxy.lan")).toThrow("proxy.lan");
  });
});
