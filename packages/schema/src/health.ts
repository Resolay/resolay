import { createRoute, z } from "@hono/zod-openapi";
import {
  DatabaseUnavailableProblem,
  MigrationsPendingProblem,
  problemMediaType,
} from "./problem.ts";

export const Liveness = z
  .object({ status: z.literal("ok") })
  .openapi("Liveness");
export type Liveness = z.infer<typeof Liveness>;

export const Readiness = z
  .object({ status: z.literal("ready") })
  .openapi("Readiness");
export type Readiness = z.infer<typeof Readiness>;

export const NotReadyProblem = z
  .discriminatedUnion("type", [
    DatabaseUnavailableProblem,
    MigrationsPendingProblem,
  ])
  .openapi("NotReadyProblem");
export type NotReadyProblem = z.infer<typeof NotReadyProblem>;

export const healthzRoute = createRoute({
  method: "get",
  path: "/healthz",
  operationId: "getLiveness",
  responses: {
    200: {
      description: "The process is up.",
      content: { "application/json": { schema: Liveness } },
    },
  },
});

export const readyzRoute = createRoute({
  method: "get",
  path: "/readyz",
  operationId: "getReadiness",
  responses: {
    200: {
      description: "The database answers and every migration is applied.",
      content: { "application/json": { schema: Readiness } },
    },
    503: {
      description: "The database is unreachable or migrations are pending.",
      content: { [problemMediaType]: { schema: NotReadyProblem } },
    },
  },
});
