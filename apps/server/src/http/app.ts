import { OpenAPIHono } from "@hono/zod-openapi";
import {
  healthzRoute,
  openApiDocument,
  openApiDocumentRoute,
  readyzRoute,
} from "@resolay/schema";
import type pg from "pg";
import { pendingMigrations } from "../db/migrations.ts";
import { problem, validationHook } from "./problem.ts";

export type AppDependencies = { pool: pg.Pool };

export function createApp({ pool }: AppDependencies) {
  const app = new OpenAPIHono({ defaultHook: validationHook });

  app.openapi(healthzRoute, (c) => c.json({ status: "ok" as const }, 200));

  app.openapi(readyzRoute, async (c) => {
    let pending: string[];
    try {
      pending = await pendingMigrations(pool);
    } catch {
      return problem(c, "database-unavailable");
    }
    if (pending.length > 0) {
      return problem(c, "migrations-pending", { pendingMigrations: pending });
    }
    return c.json({ status: "ready" as const }, 200);
  });

  const document = openApiDocument();
  app.openapi(openApiDocumentRoute, (c) => c.json(document, 200));

  return app;
}
