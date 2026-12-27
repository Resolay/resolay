import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { compress } from "hono/compress";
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
  app.get(
    "*",
    compress(),
    async (c, next) => {
      c.header(
        "cache-control",
        isHashedAsset(c.req.path) ? hashedAssetCache : revalidate,
      );
      await next();
    },
    serveStatic({ root: webApp.root, precompressed: true }),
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
