import type { MiddlewareHandler } from "hono";

const everyAnswer = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

const htmlPage = {
  "Content-Security-Policy":
    "script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
};

export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  const isHtml = c.res.headers.get("content-type")?.startsWith("text/html");
  const defaults = { ...everyAnswer, ...(isHtml ? htmlPage : {}) };
  for (const [name, value] of Object.entries(defaults)) {
    if (!c.res.headers.has(name)) c.header(name, value);
  }
};
