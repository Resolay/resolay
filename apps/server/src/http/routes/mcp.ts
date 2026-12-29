import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  requestBodyTooLargeMessage,
} from "@modelcontextprotocol/sdk/server/requestBody.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isJsonContentType } from "@modelcontextprotocol/sdk/shared/mediaType.js";
import { createMcpServer, writeScopesOf } from "@resolay/mcp";
import { mcpEndpoints, mcpReadOnlyRoute, type Scope } from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import type { Context } from "hono";
import { z } from "zod";
import {
  resourceMetadataUrl,
  scopeChallengeOf,
} from "../../auth/oauth/metadata.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, callerOfBearer } from "../caller.ts";
import { problem } from "../problem.ts";

const ToolCall = z.object({
  method: z.literal("tools/call"),
  params: z.object({ name: z.string(), arguments: z.unknown().optional() }),
});

function writeScopesOfCall(message: unknown, agent: boolean): Scope[] {
  const { data } = ToolCall.safeParse(message);
  return data
    ? writeScopesOf(data.params.name, data.params.arguments, { agent })
    : [];
}

const forwardedHeaders = ["user-agent", "x-forwarded-for"];
const requiredMediaTypes = ["application/json", "text/event-stream"];
const qualityValue = /^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/;

function refusal(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

const methodNotAllowed = refusal(-32000, "Method not allowed.");
const notAcceptable = refusal(
  -32000,
  "Not Acceptable: Client must accept both application/json and text/event-stream",
);
const unsupportedMediaType = refusal(
  -32000,
  "Unsupported Media Type: Content-Type must be application/json",
);
const bodyTooLarge = refusal(
  -32000,
  requestBodyTooLargeMessage(DEFAULT_MAX_REQUEST_BODY_SIZE),
);
const notJson = refusal(-32700, "Parse error: Invalid JSON");
const batchRefused = refusal(
  -32600,
  "Invalid Request: Send one message per request.",
);

async function readMcpBody(
  c: Context<AppEnv>,
): Promise<{ text: string } | { refused: Response }> {
  if (Number(c.req.header("content-length")) > DEFAULT_MAX_REQUEST_BODY_SIZE) {
    return { refused: c.json(bodyTooLarge, 413) };
  }
  const { body, signal } = c.req.raw;
  if (!body) return { refused: c.json(notJson, 400) };

  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text: string | null = "";
  let received = 0;
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;
      received += value.byteLength;
      if (received > DEFAULT_MAX_REQUEST_BODY_SIZE) {
        return { refused: c.json(bodyTooLarge, 413) };
      }
      if (text !== null) {
        try {
          text += decoder.decode(value, { stream: true });
        } catch {
          text = null;
        }
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  if (signal.aborted || text === null) return { refused: c.json(notJson, 400) };
  try {
    return { text: text + decoder.decode() };
  } catch {
    return { refused: c.json(notJson, 400) };
  }
}

function isTokenCharacter(character: string | undefined): boolean {
  if (character === undefined) return false;
  const code = character.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    "!#$%&'*+-.^_`|~".includes(character)
  );
}

function tokenOf(
  header: string,
  start: number,
): { value: string; next: number } | null {
  let next = start;
  while (isTokenCharacter(header[next])) next += 1;
  return next === start ? null : { value: header.slice(start, next), next };
}

function isQuotedText(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x20 ||
    code === 0x21 ||
    (code >= 0x23 && code <= 0x5b) ||
    (code >= 0x5d && code <= 0x7e) ||
    (code >= 0x80 && code <= 0xff)
  );
}

function isQuotedPair(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x20 ||
    (code >= 0x21 && code <= 0x7e) ||
    (code >= 0x80 && code <= 0xff)
  );
}

function quotedStringEnd(
  header: string,
  start: number,
): { next: number; valid: boolean } {
  let valid = true;
  let next = start + 1;
  while (next < header.length) {
    const character = header[next];
    const code = character?.charCodeAt(0) ?? -1;
    if (character === '"') return { next: next + 1, valid };
    if (character === "\\") {
      next += 1;
      const escaped = header[next]?.charCodeAt(0) ?? -1;
      if (!isQuotedPair(escaped)) valid = false;
    } else if (!isQuotedText(code)) {
      valid = false;
    }
    next += 1;
  }
  return { next, valid: false };
}

function rangeEnd(header: string, start: number): number {
  let quoted = false;
  let escaped = false;
  for (let next = start; next < header.length; next += 1) {
    const character = header[next];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      return next;
    }
  }
  return header.length;
}

function mediaRangeOf(
  header: string,
  start: number,
): { mediaType: string; quality: number; next: number } | { next: number } {
  let next = start;
  const skipOws = () => {
    while (header[next] === " " || header[next] === "\t") next += 1;
  };
  const invalid = () => ({ next: rangeEnd(header, next) });

  skipOws();
  const type = tokenOf(header, next);
  if (!type) return invalid();
  next = type.next;
  if (header[next] !== "/") return invalid();
  next += 1;
  const subtype = tokenOf(header, next);
  if (!subtype || (type.value === "*" && subtype.value !== "*")) {
    return invalid();
  }
  next = subtype.next;

  let quality = 1;
  let qualityCount = 0;
  let valid = true;
  skipOws();
  while (header[next] === ";") {
    next += 1;
    skipOws();
    const name = tokenOf(header, next);
    if (!name) return invalid();
    next = name.next;
    if (header[next] !== "=") return invalid();
    next += 1;

    let value: string;
    let quoted = false;
    if (header[next] === '"') {
      quoted = true;
      const startValue = next;
      const parsed = quotedStringEnd(header, next);
      next = parsed.next;
      value = header.slice(startValue + 1, Math.max(startValue + 1, next - 1));
      if (!parsed.valid || header[next - 1] !== '"') valid = false;
    } else {
      const parsed = tokenOf(header, next);
      if (!parsed) return invalid();
      value = parsed.value;
      next = parsed.next;
    }

    if (name.value.toLowerCase() === "q") {
      qualityCount += 1;
      if (qualityCount > 1 || quoted || !qualityValue.test(value)) {
        valid = false;
      } else {
        quality = Number(value);
      }
    }
    skipOws();
  }

  if (header[next] !== "," && next !== header.length) return invalid();
  if (!valid) return { next };
  return {
    mediaType: `${type.value}/${subtype.value}`.toLowerCase(),
    quality,
    next,
  };
}

function acceptableMediaTypes(header: string): Set<string> {
  const acceptable = new Set<string>();
  let next = 0;
  while (next < header.length) {
    const range = mediaRangeOf(header, next);
    if ("mediaType" in range && range.quality > 0) {
      acceptable.add(range.mediaType);
    }
    if (range.next >= header.length) break;
    next = range.next + 1;
  }
  return acceptable;
}

async function oneMessageOf(
  c: Context<AppEnv>,
): Promise<{ message: unknown } | { refused: Response }> {
  const acceptable = acceptableMediaTypes(c.req.header("accept") ?? "");
  if (!requiredMediaTypes.every((type) => acceptable.has(type))) {
    return { refused: c.json(notAcceptable, 406) };
  }
  if (!isJsonContentType(c.req.header("content-type") ?? null)) {
    return { refused: c.json(unsupportedMediaType, 415) };
  }
  const body = await readMcpBody(c);
  if ("refused" in body) return body;
  let message: unknown;
  try {
    message = JSON.parse(body.text);
  } catch {
    return { refused: c.json(notJson, 400) };
  }
  return Array.isArray(message)
    ? { refused: c.json(batchRefused, 400) }
    : { message };
}

function unauthenticated(c: Context<AppEnv>, challenged: string): Response {
  c.header("www-authenticate", challenged);
  return problem(c, "unauthenticated");
}

function forwarded(c: Context<AppEnv>): Record<string, string> {
  return Object.fromEntries(
    forwardedHeaders.flatMap((name) => {
      const value = c.req.header(name);
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

export function registerMcpRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, oauthSignIn }: AppDependencies,
): void {
  for (const endpoint of mcpEndpoints) {
    const readOnly = endpoint === mcpReadOnlyRoute.path;
    const metadata = oauthSignIn
      ? `, resource_metadata="${resourceMetadataUrl(publicUrl, endpoint)}"`
      : "";
    const scope = oauthSignIn ? `, scope="${scopeChallengeOf(endpoint)}"` : "";
    const challenge = `Bearer realm="resolay"${metadata}${scope}`;
    const insufficientScopeChallenge = `Bearer error="insufficient_scope"${scope}${metadata}`;
    app.all(endpoint, async (c) => {
      const origin = c.req.header("origin");
      if (origin !== undefined && origin !== publicUrl.origin) {
        return problem(c, "origin-mismatch");
      }
      if (c.req.method !== "POST") {
        return c.json(methodNotAllowed, 405, { allow: "POST" });
      }
      const authorization = c.req.header("authorization");
      if (authorization === undefined) {
        return unauthenticated(c, challenge);
      }
      const caller = await callerOfBearer(db, authorization, endpoint, "mcp");
      if (!caller) {
        return unauthenticated(c, `${challenge}, error="invalid_token"`);
      }
      const body = await oneMessageOf(c);
      if ("refused" in body) return body.refused;
      const isAgent = caller.actor.kind === "agent";
      const needed = readOnly ? [] : writeScopesOfCall(body.message, isAgent);
      if (needed.length && !needed.some((scope) => caller.scopes.has(scope))) {
        const { credential } = caller;
        const readAtMost =
          credential.kind === "oauth" && credential.maximumAccess === "read";
        c.header(
          "www-authenticate",
          readAtMost
            ? `${insufficientScopeChallenge}, error_description="The maximum access of this OAuth client is read only."`
            : insufficientScopeChallenge,
        );
        return problem(c, "forbidden");
      }
      const client = createClient({
        baseUrl: publicUrl.origin,
        fetch: async (input, init) =>
          app.fetch(new Request(input, init), {
            ...c.env,
            mcpEndpoint: endpoint,
          }),
        headers: { ...forwarded(c), authorization },
      });
      const server = createMcpServer(client, {
        readOnly,
        actor: { id: caller.actor.id, kind: caller.actor.kind },
        signal: c.req.raw.signal,
      });
      const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      const headers = new Headers(c.req.raw.headers);
      headers.set("accept", requiredMediaTypes.join(", "));
      const request = new Request(c.req.url, {
        method: c.req.method,
        headers,
      });
      try {
        await server.connect(transport);
        return await transport.handleRequest(request, {
          parsedBody: body.message,
        });
      } finally {
        await server.close();
      }
    });
  }
}
