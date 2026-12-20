import { describe, expect, test } from "vitest";
import { redirectTargetOf } from "../src/auth/oauth/redirect-uri.ts";
import {
  type PresentedRefresh,
  refreshTransition,
} from "../src/auth/oauth/refresh.ts";

const clientId = "a".repeat(32);
const at = new Date("2026-12-20T12:00:00Z");
const minutes = (count: number) => new Date(at.getTime() + count * 60_000);
const successorHash = Buffer.from("successor");

function refresh(fields: Partial<PresentedRefresh> = {}): PresentedRefresh {
  return {
    clientId,
    expiresAt: minutes(60),
    usedAt: null,
    personActive: true,
    successor: null,
    ...fields,
  };
}

describe("the refresh chain", () => {
  test.each([
    {
      state: "an unused refresh token",
      presented: refresh(),
      answer: { kind: "rotate" },
    },
    {
      state: "a refresh token used 30 minutes ago whose successor is unused",
      presented: refresh({
        usedAt: minutes(-30),
        successor: { hash: successorHash, usedAt: null },
      }),
      answer: { kind: "replace-successor", successor: successorHash },
    },
    {
      state: "another client's refresh token",
      presented: refresh({ clientId: "b".repeat(32) }),
      answer: { kind: "refuse" },
    },
    {
      state: "a refresh token at its expiry",
      presented: refresh({ expiresAt: at }),
      answer: { kind: "refuse" },
    },
    {
      state: "a deactivated person's refresh token",
      presented: refresh({ personActive: false }),
      answer: { kind: "refuse" },
    },
    {
      state: "a refresh token used 31 minutes ago whose successor is unused",
      presented: refresh({
        usedAt: minutes(-31),
        successor: { hash: successorHash, usedAt: null },
      }),
      answer: { kind: "refuse" },
    },
    {
      state: "a refresh token used a minute ago whose successor was used",
      presented: refresh({
        usedAt: minutes(-1),
        successor: { hash: successorHash, usedAt: at },
      }),
      answer: { kind: "refuse" },
    },
    {
      state: "a refresh token used a minute ago whose successor is gone",
      presented: refresh({ usedAt: minutes(-1), successor: null }),
      answer: { kind: "refuse" },
    },
  ])("$state: $answer.kind", ({ presented, answer }) => {
    expect(refreshTransition(presented, clientId, at)).toEqual(answer);
  });
});

describe("redirect URIs", () => {
  test.each([
    ["https://client.example.test/callback", "https", "client.example.test"],
    [
      "https://client.example.test:8443/cb?x=1",
      "https",
      "client.example.test:8443",
    ],
    ["http://127.0.0.1/callback", "loopback", "127.0.0.1"],
    ["http://127.0.0.1:33418/callback", "loopback", "127.0.0.1:33418"],
    ["http://[::1]:8080/callback", "loopback", "[::1]:8080"],
    ["http://localhost:3000/callback", "loopback", "localhost:3000"],
    ["com.example.app:/callback", "private-use", "com.example.app"],
  ])("%s is accepted as %s with host %s", (uri, kind, host) => {
    expect(redirectTargetOf(uri)).toEqual({ kind, host });
  });

  test.each([
    "http://client.example.test/callback",
    "http://localhost.example.test/callback",
    "http://127.0.0.2/callback",
    "https://client.example.test/callback#",
    "https://client.example.test/callback#fragment",
    "http://127.0.0.1/callback#fragment",
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "myapp:/callback",
    "callback",
    "",
  ])("%s is refused", (uri) => {
    expect(redirectTargetOf(uri)).toBeNull();
  });
});
