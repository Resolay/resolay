import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { problem } from "./problem.ts";

export const defaultRequestBodyMaxBytes = 2 * 1024 * 1024;
export const oauthFormBodyMaxBytes = 16 * 1024;

function refuseBodiesOver(maxBytes: number): MiddlewareHandler {
  return bodyLimit({
    maxSize: maxBytes,
    onError: (c) => {
      c.header("Connection", "close");
      return problem(c, "body-too-large", { maxBytes });
    },
  });
}

const withinDefaultLimit = refuseBodiesOver(defaultRequestBodyMaxBytes);
const withinOAuthFormLimit = refuseBodiesOver(oauthFormBodyMaxBytes);

const readsItsOwnBoundedBody = (path: string) =>
  path === "/mcp" || path.startsWith("/mcp/");

export const requestBodyLimit: MiddlewareHandler = (c, next) => {
  if (readsItsOwnBoundedBody(c.req.path)) return next();
  return c.req.path.startsWith("/oauth/")
    ? withinOAuthFormLimit(c, next)
    : withinDefaultLimit(c, next);
};
