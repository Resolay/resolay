import type { Scope } from "@resolay/schema";
import { createMiddleware } from "hono/factory";
import type { AppDependencies } from "./app.ts";
import { type AppEnv, authorize, visiting } from "./caller.ts";
import { problem } from "./problem.ts";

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
