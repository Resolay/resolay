import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
} from "node:zlib";
import { problemMediaType } from "@resolay/schema";
import pg from "pg";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { loadWebApp, type WebApp } from "../src/http/web-app.ts";
import { appFor, type TestApp } from "./client.ts";
import { createDatabase } from "./database.ts";

const indexHtml =
  '<!doctype html><title>Resolay</title><div id="root"></div><script type="module" src="/assets/index-3f2a1b.js"></script>';
const script = 'document.title = "Resolay";\n'.repeat(100);
const brotliScript = brotliCompressSync(script);
const gzipScript = gzipSync(script);
const serviceWorker = 'self.addEventListener("fetch", () => {});';

let app: TestApp;
let webApp: WebApp;

beforeAll(async () => {
  const directory = await mkdtemp(join(tmpdir(), "resolay-web-"));
  const root = join(directory, "dist");
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "index.html"), indexHtml);
  await writeFile(join(root, "assets", "index-3f2a1b.js"), script);
  await writeFile(join(root, "assets", "index-3f2a1b.js.br"), brotliScript);
  await writeFile(join(root, "assets", "index-3f2a1b.js.gz"), gzipScript);
  await writeFile(join(root, "appearance.js"), script);
  await writeFile(join(root, "favicon.svg"), "<svg/>");
  await writeFile(join(root, "manifest.webmanifest"), '{"name":"Resolay"}');
  await writeFile(join(root, "sw.js"), serviceWorker);
  await writeFile(join(directory, "secret.txt"), "outside the web app");
  webApp = (await loadWebApp(join(root, "index.html"))) as WebApp;
  const unreachable = new pg.Pool({
    connectionString: "postgres://nobody@127.0.0.1:1/none",
  });
  app = appFor({ pool: unreachable }, { webApp });
});

describe("the web app", () => {
  test.each(["/", "/setup", "/tasks/ENG-1", "/sign-in?redirect=%2F"])(
    "GET %s answers the app's index.html, revalidated on every load",
    async (path) => {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^text\/html/);
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(await response.text()).toBe(indexHtml);
    },
  );

  test("a hashed asset is served with a year-long immutable cache", async () => {
    const response = await app.request("/assets/index-3f2a1b.js");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await response.text()).toBe(script);
  });

  test("the index fallback and files without compressed copies still support gzip", async () => {
    for (const [path, content] of [
      ["/tasks/ENG-1", indexHtml],
      ["/appearance.js", script],
    ] as const) {
      const response = await app.request(path, {
        headers: { "accept-encoding": "gzip, deflate, br" },
      });
      expect(response.headers.get("content-encoding")).toBe("gzip");
      const body = response.body?.pipeThrough(new DecompressionStream("gzip"));
      expect(await new Response(body).text()).toBe(content);
    }
  });

  test("concurrent downloads use the accepted representation without starting compression", async () => {
    const compression = vi.spyOn(globalThis, "CompressionStream");
    try {
      const path = "/assets/index-3f2a1b.js";
      const cases = [
        ["br, gzip", "br", brotliScript, brotliDecompressSync],
        ["gzip", "gzip", gzipScript, gunzipSync],
        ["", null, Buffer.from(script), Buffer.from],
        ["br;q=0", null, Buffer.from(script), Buffer.from],
        ["br;q=0, gzip;q=0.5", "gzip", gzipScript, gunzipSync],
      ] as const;
      for (const [accept, encoding, expected, decode] of cases) {
        const headers: Record<string, string> = accept
          ? { "accept-encoding": accept }
          : {};
        await Promise.all(
          Array.from({ length: 8 }, async () => {
            const response = await app.request(path, { headers });
            expect(response.status).toBe(200);
            expect(response.headers.get("content-encoding")).toBe(encoding);
            expect(response.headers.get("content-type")).toMatch(
              /^text\/javascript/,
            );
            expect(response.headers.get("cache-control")).toBe(
              "public, max-age=31536000, immutable",
            );
            expect(response.headers.get("vary")).toBe("Accept-Encoding");
            const bytes = Buffer.from(await response.arrayBuffer());
            expect(bytes).toEqual(expected);
            expect(decode(bytes).toString()).toBe(script);
          }),
        );
        const head = await app.request(path, { method: "HEAD", headers });
        expect(head.headers.get("content-encoding")).toBe(encoding);
        expect(head.headers.get("content-length")).toBe(
          String(expected.length),
        );
        expect(await head.text()).toBe("");
        const range = await app.request(path, {
          headers: { ...headers, Range: "bytes=0-4" },
        });
        expect(range.status).toBe(206);
        expect(range.headers.get("content-encoding")).toBe(encoding);
        expect(range.headers.get("content-range")).toBe(
          `bytes 0-4/${expected.length}`,
        );
        expect(Buffer.from(await range.arrayBuffer())).toEqual(
          expected.subarray(0, 5),
        );
      }
      expect((await app.request(`${path}.br`)).status).toBe(404);
      expect((await app.request(`${path}.gz`)).status).toBe(404);
      expect(compression).not.toHaveBeenCalled();
    } finally {
      compression.mockRestore();
    }
  });

  test("a file outside assets is served but revalidated", async () => {
    const response = await app.request("/favicon.svg");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-cache");
  });

  test("the web app manifest is served as application/manifest+json, so browsers offer to install the app", async () => {
    const response = await app.request("/manifest.webmanifest");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(
      /^application\/manifest\+json/,
    );
    expect(await response.json()).toEqual({ name: "Resolay" });
  });

  test("the service worker is served at the root as JavaScript and revalidated, so a new build replaces it on the next load", async () => {
    const response = await app.request("/sw.js");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(await response.text()).toBe(serviceWorker);
  });

  test("a hashed asset missing from this build answers 404, so a service worker never saves the index under a script's name", async () => {
    const response = await app.request("/assets/index-0ld0ld.js");
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toMatch(/^text\/html/);
  });

  test("a path that climbs out of the build gets the index, not the file", async () => {
    const response = await app.request("/..%2fsecret.txt");
    expect(await response.text()).toBe(indexHtml);
  });

  test("the consent page at /oauth/consent is the app's index.html, never cached and never framed", async () => {
    const testDatabase = await createDatabase();
    const withDatabase = appFor(testDatabase, { webApp });
    const response = await withDatabase.request("/oauth/consent?request=x");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(indexHtml);
    expect(response.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'none'",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("an unknown API path answers a 404 problem, not the app", async () => {
    const testDatabase = await createDatabase();
    const withDatabase = appFor(testDatabase, { webApp });
    for (const path of ["/api/v1/nothing-here", "/api/v2/tasks"]) {
      const response = await withDatabase.request(path);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe(problemMediaType);
      expect(await response.json()).toMatchObject({
        type: "urn:resolay:problem:not-found",
      });
    }
  });

  test("no path under /.well-known/ gets the app's index.html: the OAuth metadata documents answer JSON and any other path a 404 problem", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource/mcp/readonly",
      "/.well-known/oauth-authorization-server",
    ]) {
      const response = await app.request(path);
      expect([path, response.status]).toEqual([path, 200]);
      expect(response.headers.get("content-type")).toMatch(
        /^application\/json/,
      );
    }
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/openid-configuration",
      "/.well-known/",
    ]) {
      const response = await app.request(path);
      expect([path, response.status]).toEqual([path, 404]);
      expect(response.headers.get("content-type")).toBe(problemMediaType);
    }
  });

  test("health checks keep answering JSON", async () => {
    const response = await app.request("/healthz");
    expect(await response.json()).toEqual({ status: "ok" });
  });
});

test("a missing build loads as no web app", async () => {
  const directory = await mkdtemp(join(tmpdir(), "resolay-web-"));
  expect(await loadWebApp(join(directory, "index.html"))).toBeNull();
});
