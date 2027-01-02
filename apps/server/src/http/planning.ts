import type { ProblemSlug, Scope } from "@resolay/schema";
import type { Context, TypedResponse } from "hono";
import { createMiddleware } from "hono/factory";
import type { JSONParsed } from "hono/utils/types";
import type { Database, Transaction } from "../db/client.ts";
import { isOfCurrentGeneration } from "../db/planning-tag.ts";
import type { Refusable } from "../events/log.ts";
import type { AppDependencies } from "./app.ts";
import { type AppEnv, authorize, visiting } from "./caller.ts";
import {
  idempotencyRequest,
  replayHeaders,
  transactIdempotently,
  unanswered,
} from "./idempotency.ts";
import { decodeCursor } from "./pagination.ts";
import { type ProblemResponse, problem } from "./problem.ts";

export const admitPlanning = (
  planning: AppDependencies["planning"],
  scope: Extract<Scope, "read" | "tasks:write">,
) =>
  createMiddleware<AppEnv>(async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const auth = visiting(authorize(c, "read"));
    if (!auth.caller) return auth.denied;
    if (!auth.caller.scopes.has(scope)) return problem(c, "forbidden");
    if (planning === "closed") return problem(c, "planning-suspended");
    c.set("planner", auth.caller);
    return next();
  });

type Answer<Saved, Status extends 200 | 201> = Response &
  TypedResponse<JSONParsed<Saved>, Status, "json">;
type Tagged = object & { etag?: string };
type NotFound = ProblemResponse<"not-found", Record<never, never>>;

export function answerFound<Found extends Tagged>(
  c: Context<AppEnv>,
  found: Found | null,
): Answer<Found, 200> | NotFound {
  if (!found) return problem(c, "not-found");
  return c.json(found, 200, found.etag ? { ETag: found.etag } : {});
}

export async function answerPage<Page extends Tagged>(
  c: Context<AppEnv>,
  cursor: string | undefined,
  read: (after: string | null) => Promise<Page | null>,
) {
  const start = decodeCursor(cursor);
  if (!start.valid) return problem(c, "validation", { errors: start.errors });
  return answerFound(c, await read(start.after));
}

export async function writePlanned<
  Body,
  Refusal extends { problem: ProblemSlug },
  Stale extends Refusal,
  Receipt extends object,
  Saved extends { etag: string },
  Status extends 200 | 201,
>(
  c: Context<AppEnv>,
  db: Database,
  sent: {
    headers: { "idempotency-key": string; "if-match": string };
    body: Body;
  },
  status: Status,
  stale: Stale,
  work: (
    tx: Transaction,
    body: Body,
    tag: string,
  ) => Promise<Refusable<Receipt, Refusal>>,
  read: (receipt: unknown) => Promise<Saved | null>,
): Promise<
  ReturnType<typeof unanswered<Refusal>> | NotFound | Answer<Saved, Status>
> {
  const { "idempotency-key": key, "if-match": tag } = sent.headers;
  if (!(await isOfCurrentGeneration(db, tag)))
    return unanswered<Refusal>(c, { outcome: "refused", refusal: stale });
  const { id } = c.get("planner").actor;
  const run = await transactIdempotently(
    db,
    idempotencyRequest(c, id, key, sent.body, tag),
    (tx) => work(tx, sent.body, tag),
    (saved) => ({ status: 200, body: saved }),
  );
  if (run.outcome !== "answered") return unanswered(c, run);
  const saved = await read(run.response.body);
  if (!saved) return problem(c, "not-found");
  const headers = { ETag: saved.etag, ...replayHeaders(run.replayed) };
  return c.json(saved, status, headers);
}
