import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { compress } from "hono/compress";
import { parseAccept } from "hono/utils/accept";
import type { AppEnv } from "./caller.ts";

export type WebApp = { root: string; indexHtml: string };

export function builtWebAppIndex(): string {
  return fileURLToPath(import.meta.resolve("@resolay/web/index.html"));
}

export async function loadWebApp(indexPath: string): Promise<WebApp | null> {
  try {
    const indexHtml = await readFile(indexPath, "utf8");
    return { root: dirname(indexPath), indexHtml };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const hashedAssetCache = "public, max-age=31536000, immutable";
const revalidate = "no-cache";

export function serveWebApp(app: OpenAPIHono<AppEnv>, webApp: WebApp): void {
  const serve = serveStatic<AppEnv>({ root: webApp.root, precompressed: true });
  app.get(
    "*",
    compress(),
    async (c, next) => {
      c.header(
        "cache-control",
        isHashedAsset(c.req.path) ? hashedAssetCache : revalidate,
      );
      if (/\.(?:br|gz|zst)$/i.test(c.req.path)) return c.notFound();
      return next();
    },
    async (c, next) => {
      const headers = c.req.raw.headers;
      const original = headers.get("accept-encoding");
      const accept = parseAccept(original?.toLowerCase() ?? "");
      const wildcard = accept.find(({ type }) => type === "*")?.q ?? 0;
      const allowed = ["br", "gzip"].filter(
        (coding) =>
          (accept.find(({ type }) => type === coding)?.q ?? wildcard) > 0,
      );
      if (original !== null) headers.set("accept-encoding", allowed.join(", "));
      try {
        const response = await serve(c, async () => {});
        if (response && !response.headers.has("content-encoding"))
          response.headers.append("Vary", "Accept-Encoding");
        if (response) return response;
      } finally {
        if (original !== null) headers.set("accept-encoding", original);
      }
      return next();
    },
  );
  app.get("*", (c) =>
    isHashedAsset(c.req.path)
      ? c.notFound()
      : c.html(webApp.indexHtml, 200, { "cache-control": revalidate }),
  );
}

function isHashedAsset(path: string): boolean {
  return path.startsWith("/assets/");
}
