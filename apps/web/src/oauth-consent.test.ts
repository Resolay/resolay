import { describe, expect, test } from "vitest";
import { approvalDestination } from "./oauth-consent.ts";

describe("approvalDestination", () => {
  test("an https or http redirect URI is named by its host", () => {
    expect(
      approvalDestination({
        redirectHost: "client.example.test:8443",
        redirectAppScheme: null,
      }),
    ).toBe("client.example.test:8443");
  });

  test("a private-use redirect URI without a host is named as the app that handles its scheme", () => {
    expect(
      approvalDestination({
        redirectHost: null,
        redirectAppScheme: "com.example.app",
      }),
    ).toBe("the app that handles com.example.app:");
  });

  test("a private-use redirect URI with a host is named as the app that handles its scheme, then the host", () => {
    expect(
      approvalDestination({
        redirectHost: "callback.example.test",
        redirectAppScheme: "com.example.app",
      }),
    ).toBe("the app that handles com.example.app: (callback.example.test)");
  });
});
