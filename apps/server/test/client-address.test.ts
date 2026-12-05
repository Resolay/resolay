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

  test("an entry that does not parse is refused and named", () => {
    expect(() => parseTrustedProxies("10.0.0.0/40")).toThrow("10.0.0.0/40");
    expect(() => parseTrustedProxies("proxy.lan")).toThrow("proxy.lan");
  });
});
