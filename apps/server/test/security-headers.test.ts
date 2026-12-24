import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import pg from "pg";
import { beforeAll, describe, expect, test } from "vitest";
import { securityHeaders } from "../src/http/security-headers.ts";
import { loadWebApp } from "../src/http/web-app.ts";
import { appFor, type TestApp } from "./client.ts";
import { createDatabase } from "./database.ts";

const pagePolicy =
  "script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
const oauthPolicy = "frame-ancestors 'none'";

const authorizationRequest = `/oauth/authorize?${new URLSearchParams({
  response_type: "code",
  client_id: "a".repeat(32),
  redirect_uri: "http://127.0.0.1/callback",
  code_challenge: "a".repeat(43),
  code_challenge_method: "S256",
})}`;

let app: TestApp;
let withoutDatabase: TestApp;

beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), "resolay-headers-"));
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "index.html"), "<!doctype html>");
  await writeFile(join(root, "assets", "index-1.js"), "export {};");
  await writeFile(join(root, "favicon.svg"), "<svg/>");
  await writeFile(join(root, "sw.js"), "self.skipWaiting();");
  const webApp = await loadWebApp(join(root, "index.html"));
  app = appFor(await createDatabase(), { webApp });
  withoutDatabase = appFor(
    {
      pool: new pg.Pool({
        connectionString: "postgres://nobody@127.0.0.1:1/none",
      }),
    },
    { webApp },
  );
});

function headersOf(response: Response) {
  return {
    status: response.status,
    contentType: response.headers.get("x-content-type-options"),
    referrer: response.headers.get("referrer-policy"),
    policy: response.headers.get("content-security-policy"),
  };
}

describe("the headers of every answer", () => {
  test.each([
    ["an API answer", "GET", "/api/v1/instance", 200, null],
    ["an API refusal", "GET", "/api/v1/me", 401, null],
    ["an unknown API path", "GET", "/api/v1/nothing-here", 404, null],
    ["a hashed asset", "GET", "/assets/index-1.js", 200, null],
    ["a missing asset", "GET", "/assets/index-0.js", 404, null],
    ["a static file", "GET", "/favicon.svg", 200, null],
    ["the service worker", "GET", "/sw.js", 200, null],
    ["the health check", "GET", "/healthz", 200, null],
    ["the readiness check", "GET", "/readyz", 200, null],
    ["an MCP answer", "POST", "/mcp", 401, null],
    [
      "the OAuth metadata",
      "GET",
      "/.well-known/oauth-authorization-server",
      200,
      null,
    ],
    ["an OAuth answer", "POST", "/oauth/token", 400, oauthPolicy],
    ["a redirect", "GET", authorizationRequest, 302, oauthPolicy],
    ["an OAuth page", "GET", "/oauth/authorize", 400, oauthPolicy],
  ])("%s: %s %s", async (_, method, path, status, policy) => {
    expect(headersOf(await app.request(path, { method }))).toEqual({
      status,
      contentType: "nosniff",
      referrer: "same-origin",
      policy,
    });
  });

  test("an internal error", async () => {
    const response = await withoutDatabase.request("/api/v1/instance");
    expect(headersOf(response)).toEqual({
      status: 500,
      contentType: "nosniff",
      referrer: "same-origin",
      policy: null,
    });
  });
});

test.each(["/", "/index.html", "/sign-in", "/tasks/ENG-1"])(
  "the HTML page %s carries the content policy, compressed or not",
  async (path) => {
    for (const encoding of ["identity", "gzip"]) {
      const response = await app.request(path, {
        headers: { "accept-encoding": encoding },
      });
      expect(headersOf(response)).toEqual({
        status: 200,
        contentType: "nosniff",
        referrer: "same-origin",
        policy: pagePolicy,
      });
    }
  },
);

test("a value that a route sets itself wins", async () => {
  const own = {
    "X-Content-Type-Options": "own-type",
    "Referrer-Policy": "origin",
    "Content-Security-Policy": "default-src 'none'",
  };
  const routes = new Hono().use(securityHeaders);
  routes.get("/", (c) => c.html("<p>Own</p>", 200, own));
  expect(headersOf(await routes.request("/"))).toEqual({
    status: 200,
    contentType: "own-type",
    referrer: "origin",
    policy: "default-src 'none'",
  });
});
