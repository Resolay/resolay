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
  type IdempotentRun,
  idempotencyRequest,
  replayHeaders,
  transactIdempotently,
  unanswered,
} from "./idempotency.ts";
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

export async function transactPlanned<
  Body,
  Refusal,
  Stale extends Refusal,
  Saved extends object,
>(
  c: Context<AppEnv>,
  db: Database,
  sent: {
    headers: { "idempotency-key": string; "if-match": string };
    body: Body;
  },
  stale: Stale,
  work: (
    tx: Transaction,
    body: Body,
    tag: string,
  ) => Promise<Refusable<Saved, Refusal>>,
): Promise<IdempotentRun<Refusal>> {
  const { "idempotency-key": key, "if-match": tag } = sent.headers;
  if (!(await isOfCurrentGeneration(db, tag)))
    return { outcome: "refused", refusal: stale };
  const { id } = c.get("planner").actor;
  return transactIdempotently(
    db,
    idempotencyRequest(c, id, key, sent.body, tag),
    (tx) => work(tx, sent.body, tag),
    (saved) => ({ status: 200, body: saved }),
  );
}

export async function answerPlanned<
  Saved extends { etag: string },
  Status extends 200 | 201,
  Refusal extends { problem: ProblemSlug },
>(
  c: Context<AppEnv>,
  run: IdempotentRun<Refusal>,
  status: Status,
  read: (receipt: unknown) => Promise<Saved | null>,
): Promise<
  | ReturnType<typeof unanswered<Refusal>>
  | ProblemResponse<"not-found", Record<never, never>>
  | (Response & TypedResponse<JSONParsed<Saved>, Status, "json">)
> {
  if (run.outcome !== "answered") return unanswered(c, run);
  const saved = await read(run.response.body);
  if (!saved) return problem(c, "not-found");
  const headers = { ETag: saved.etag, ...replayHeaders(run.replayed) };
  return c.json(saved, status, headers);
}
