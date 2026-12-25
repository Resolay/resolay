import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isSamlAcsPost } from "./caller.ts";
import { problem } from "./problem.ts";

export const defaultRequestBodyMaxBytes = 2 * 1024 * 1024;
export const oauthFormBodyMaxBytes = 16 * 1024;
const samlAcsBodyMaxBytes = 256 * 1024;

function refuseBodiesOver(maxBytes: number): MiddlewareHandler {
  return bodyLimit({
    maxSize: maxBytes,
    onError: (c) => {
      c.header("Connection", "close");
      return problem(c, "body-too-large", { maxBytes });
    },
  });
}

export const withinDefaultLimit = refuseBodiesOver(defaultRequestBodyMaxBytes);
const withinOAuthFormLimit = refuseBodiesOver(oauthFormBodyMaxBytes);
const withinSamlAcsLimit = refuseBodiesOver(samlAcsBodyMaxBytes);

const readsItsOwnBoundedBody = (path: string) =>
  path === "/mcp" || path.startsWith("/mcp/");

export const requestBodyLimit: MiddlewareHandler = (c, next) => {
  if (readsItsOwnBoundedBody(c.req.path)) return next();
  if (isSamlAcsPost(c)) return withinSamlAcsLimit(c, next);
  return c.req.path.startsWith("/oauth/")
    ? withinOAuthFormLimit(c, next)
    : withinDefaultLimit(c, next);
};
