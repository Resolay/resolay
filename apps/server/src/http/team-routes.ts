import type { OpenAPIHono, RouteConfig, RouteHandler } from "@hono/zod-openapi";
import type { AppEnv } from "./caller.ts";

export function registerTeamRoute<Route extends RouteConfig>(
  app: OpenAPIHono<AppEnv>,
  routes: readonly Route[],
  handler: RouteHandler<Route, AppEnv>,
): void {
  for (const route of routes) app.openapi(route, handler);
}
