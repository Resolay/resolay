import { createHash } from "node:crypto";
import { oauthAuthorizationRequestMaxLength } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  parseAuthorizationRequest,
  verifiesChallenge,
} from "../src/auth/oauth/authorization.ts";
import { clientRefOf } from "../src/auth/oauth/clients.ts";
import {
  isRegisteredRedirectUri,
  redirectTargetOf,
  redirectWith,
} from "../src/auth/oauth/redirect-uri.ts";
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
      answer: { kind: "end-grant" },
    },
    {
      state: "a refresh token used a minute ago whose successor was used",
      presented: refresh({
        usedAt: minutes(-1),
        successor: { hash: successorHash, usedAt: at },
      }),
      answer: { kind: "end-grant" },
    },
    {
      state: "a refresh token used a minute ago whose successor is gone",
      presented: refresh({ usedAt: minutes(-1), successor: null }),
      answer: { kind: "end-grant" },
    },
    {
      state:
        "another client's refresh token used a minute ago whose successor was used",
      presented: refresh({
        clientId: "b".repeat(32),
        usedAt: minutes(-1),
        successor: { hash: successorHash, usedAt: at },
      }),
      answer: { kind: "refuse" },
    },
    {
      state: "a used refresh token at its expiry whose successor was used",
      presented: refresh({
        expiresAt: at,
        usedAt: minutes(-31),
        successor: { hash: successorHash, usedAt: at },
      }),
      answer: { kind: "refuse" },
    },
    {
      state:
        "a deactivated person's refresh token used 31 minutes ago whose successor is unused",
      presented: refresh({
        personActive: false,
        usedAt: minutes(-31),
        successor: { hash: successorHash, usedAt: null },
      }),
      answer: { kind: "refuse" },
    },
  ])("$state: $answer.kind", ({ presented, answer }) => {
    expect(refreshTransition(presented, clientId, at)).toEqual(answer);
  });
});

describe("the PKCE check", () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

  test("a verifier matches the S256 challenge it hashes to", () => {
    expect(verifiesChallenge(verifier, challenge)).toBe(true);
  });

  test("a challenge is compared as sent: one that differs in its last character but decodes to the same hash is refused", () => {
    const sameBytes = `${challenge.slice(0, -1)}N`;
    expect(Buffer.from(sameBytes, "base64url")).toEqual(
      Buffer.from(challenge, "base64url"),
    );
    expect(verifiesChallenge(verifier, sameBytes)).toBe(false);
  });

  test.each([challenge.slice(0, -1), `${challenge}A`, ""])(
    "a stored challenge of another length, %j, is refused without an error",
    (stored) => {
      expect(verifiesChallenge(verifier, stored)).toBe(false);
    },
  );

  test.each(["s".repeat(42), "s".repeat(129), `${"s".repeat(42)}+`])(
    "a verifier outside 43 to 128 unreserved characters, %j, is refused even with its own challenge",
    (outside) => {
      expect(
        verifiesChallenge(
          outside,
          createHash("sha256").update(outside).digest("base64url"),
        ),
      ).toBe(false);
    },
  );
});

describe("redirect URIs", () => {
  test.each([
    [
      "https://client.example.test/callback",
      "client.example.test",
      null,
      false,
    ],
    [
      "https://client.example.test:8443/cb?x=1",
      "client.example.test:8443",
      null,
      false,
    ],
    ["https://localhost:8443/cb", "localhost:8443", null, true],
    ["https://127.0.0.1/cb", "127.0.0.1", null, true],
    ["http://127.0.0.1/cb", "127.0.0.1", null, true],
    ["http://127.0.0.1:33418/callback", "127.0.0.1:33418", null, true],
    ["http://[::1]/cb", "[::1]", null, true],
    ["http://[::1]:8080/callback", "[::1]:8080", null, true],
    ["http://localhost:3000/callback", "localhost:3000", null, true],
    ["com.example.app:/callback", null, "com.example.app", false],
    [
      "com.example.app://callback.example.test/cb",
      "callback.example.test",
      "com.example.app",
      false,
    ],
    ["com.example.app://localhost/cb", "localhost", "com.example.app", true],
  ])(
    "%s is accepted with host %s and app scheme %s, and it is loopback (%s) by its host whatever its scheme",
    (uri, host, appScheme, loopback) => {
      expect(redirectTargetOf(uri)).toEqual({ host, appScheme, loopback });
    },
  );

  test.each([
    "http://client.example.test/callback",
    "http://localhost.example.test/callback",
    "http://127.0.0.2/callback",
    "https://client.example.test/callback#",
    "https://client.example.test/callback#fragment",
    "http://127.0.0.1/callback#fragment",
    "https://client.example.test/callback?iss=x",
    "https://client.example.test/callback?a=1&%63ode=1",
    "http://127.0.0.1/callback?error_description",
    "com.example.app:/callback?state=1",
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "myapp:/callback",
    "callback",
    "",
  ])(
    "%s is refused: not https, http on a loopback host, or a private-use scheme with a dot, or with a fragment, or with a parameter Resolay adds when it sends the browser back",
    (uri) => {
      expect(redirectTargetOf(uri)).toBeNull();
    },
  );
});

describe("a requested redirect URI against the registered ones", () => {
  test.each([
    ["http://127.0.0.1/cb", "http://127.0.0.1:53111/cb"],
    ["http://127.0.0.1:8080/cb", "http://127.0.0.1:53111/cb"],
    ["http://127.0.0.1:8080/cb", "http://127.0.0.1/cb"],
    ["http://[::1]/cb", "http://[::1]:53111/cb"],
    ["http://localhost/cb?app=1", "http://localhost:53111/cb?app=1"],
    ["http://127.0.0.1:80/cb", "http://127.0.0.1:53111/cb"],
    ["http://localhost:8000", "http://localhost:53111"],
    ["http://[::1]:80/cb?app=1", "http://[::1]/cb?app=1"],
    ["https://app.example.test:8443/cb", "https://app.example.test:8443/cb"],
    ["com.example.app:/cb", "com.example.app:/cb"],
  ])(
    "registered %s matches %s: an http URI on a loopback host whatever the port of either, as written apart from the port, and any other exactly",
    (registered, requested) => {
      expect(isRegisteredRedirectUri([registered], requested)).toBe(true);
    },
  );

  test.each([
    ["http://127.0.0.1/cb", "http://127.0.0.1:53111/other"],
    ["http://127.0.0.1/cb", "http://127.0.0.1:53111/cb/"],
    ["http://127.0.0.1/cb", "http://127.0.0.1:53111/cb?app=1"],
    ["http://127.0.0.1/cb", "http://localhost:53111/cb"],
    ["http://127.0.0.1/cb", "http://[::1]:53111/cb"],
    ["http://127.0.0.1/cb", "https://127.0.0.1:53111/cb"],
    ["http://127.0.0.1/cb", "http://127.0.0.1:53111/./cb"],
    ["http://127.0.0.1/cb", "HTTP://127.0.0.1:53111/cb"],
    ["http://localhost:8000", "http://127.0.0.1:53111"],
    ["http://localhost:8000", "http://LOCALHOST:53111"],
    ["http://localhost:8000", "http://localhost:53111/"],
    ["http://127.0.0.1:80/cb", "http://127.0.0.1:53111/CB"],
    ["http://127.0.0.1:80/cb", "http://127.0.0.1:53111/cb?"],
    ["http://[::1]:80/cb", "http://[0:0:0:0:0:0:0:1]:53111/cb"],
    [
      "http://localhost:8000@app.example.test/cb",
      "http://localhost:53111@app.example.test/cb",
    ],
    ["https://app.example.test:8443/cb", "https://app.example.test:8444/cb"],
    ["https://app.example.test/cb", "https://app.example.test:443/cb"],
    ["https://localhost:8443/cb", "https://localhost:8444/cb"],
  ])(
    "registered %s does not match %s: scheme, host, path, and query match as written, and the port too unless the URI is http on a loopback host",
    (registered, requested) => {
      expect(isRegisteredRedirectUri([registered], requested)).toBe(false);
    },
  );
});

describe("the answer redirect", () => {
  const issuer = "https://resolay.example.test";
  const answers = [
    { code: "c0de", state: "state-1", iss: issuer },
    { error: "access_denied", state: "state-1", iss: issuer },
  ];

  test.each([
    ["https://client.example.test/cb", "https://client.example.test/cb?"],
    [
      "https://client.example.test/cb?a=1",
      "https://client.example.test/cb?a=1&",
    ],
    ["https://client.example.test/cb?", "https://client.example.test/cb?"],
    [
      "https://client.example.test/cb??a=1",
      "https://client.example.test/cb??a=1&",
    ],
  ])(
    "to %s keeps its query and adds a success or error answer after it",
    (registered, kept) => {
      for (const answer of answers) {
        expect(redirectWith(registered, answer)).toBe(
          `${kept}${new URLSearchParams(answer)}`,
        );
      }
    },
  );
});

describe("client IDs", () => {
  test.each([
    [
      "3f9c1a7e5b2d4c6e8a0b1c2d3e4f5a6b",
      { kind: "registered", id: "3f9c1a7e5b2d4c6e8a0b1c2d3e4f5a6b" },
    ],
    [
      "https://client.example.test/metadata.json",
      { kind: "document", url: "https://client.example.test/metadata.json" },
    ],
  ])("%s names a client", (value, ref) => {
    expect(clientRefOf(value)).toEqual(ref);
  });

  test.each([
    "3F9C1A7E5B2D4C6E8A0B1C2D3E4F5A6B",
    "https://client.example.test",
    "https://client.example.test/",
    "http://client.example.test/metadata.json",
    "https://client.example.test/metadata.json?v=1",
    "https://client.example.test/metadata.json#x",
    "https://user@client.example.test/metadata.json",
    "https://client.example.test/a/../metadata.json",
    "https://CLIENT.example.test/metadata.json",
    "client",
  ])("%s names no client", (value) => {
    expect(clientRefOf(value)).toBeNull();
  });
});

describe("the shape of an authorization request", () => {
  const valid = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://127.0.0.1/callback",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
  };

  const authorizeUrl = (query: URLSearchParams | string) =>
    new URL(`https://resolay.test/oauth/authorize?${query}`);

  test("a complete request parses, with no state, resource, or scope", () => {
    expect(
      parseAuthorizationRequest(authorizeUrl(new URLSearchParams(valid))),
    ).toEqual({
      client: { kind: "registered", id: clientId },
      redirectUri: valid.redirect_uri,
      codeChallenge: valid.code_challenge,
      state: null,
      resource: null,
      scope: null,
    });
  });

  test.each([
    { response_type: "token" },
    { response_type: "" },
    { client_id: "" },
    { client_id: "not a client" },
    { redirect_uri: "" },
    { code_challenge: "" },
    { code_challenge: "short" },
    { code_challenge: `${valid.code_challenge}A` },
    { code_challenge_method: "plain" },
    { code_challenge_method: "" },
  ])("%o is malformed", (change) => {
    expect(
      parseAuthorizationRequest(
        authorizeUrl(new URLSearchParams({ ...valid, ...change })),
      ),
    ).toBeNull();
  });

  test("a parameter given twice is malformed", () => {
    const query = new URLSearchParams(valid);
    query.append("redirect_uri", "http://127.0.0.1/other");
    expect(parseAuthorizationRequest(authorizeUrl(query))).toBeNull();
  });

  const withState = (state: string, more = "") =>
    authorizeUrl(`${new URLSearchParams(valid)}&state=${state}${more}`);
  const room =
    oauthAuthorizationRequestMaxLength -
    withState("").pathname.length -
    withState("").search.length;

  test("a request whose percent-encoded path and query are at most 1,280 characters parses, and one character more is malformed, whichever parameter carries it", () => {
    expect(
      parseAuthorizationRequest(withState("s".repeat(room))),
    ).not.toBeNull();
    expect(
      parseAuthorizationRequest(withState("s".repeat(room + 1))),
    ).toBeNull();
    expect(
      parseAuthorizationRequest(withState("s".repeat(room - 3), "&x=s")),
    ).toBeNull();
  });

  test("the length counts characters as percent-encoded, so a state of 200 é, 1,200 characters encoded, makes a request malformed", () => {
    expect(room).toBeLessThan(1200);
    expect(
      parseAuthorizationRequest(
        authorizeUrl(new URLSearchParams({ ...valid, state: "é".repeat(200) })),
      ),
    ).toBeNull();
  });
});
