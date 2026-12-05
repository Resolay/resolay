import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
} from "@asteasolutions/zod-to-openapi";
import { createRoute, z } from "@hono/zod-openapi";
import { healthzRoute, readyzRoute } from "./health.ts";

export const OpenApiDocument = z
  .looseObject({ openapi: z.string() })
  .openapi("OpenApiDocument");
export type OpenApiDocument = z.infer<typeof OpenApiDocument>;

export const openApiDocumentRoute = createRoute({
  method: "get",
  path: "/api/v1/openapi.json",
  operationId: "getOpenApiDocument",
  responses: {
    200: {
      description: "This OpenAPI document.",
      content: { "application/json": { schema: OpenApiDocument } },
    },
  },
});

export const contractRoutes = [
  healthzRoute,
  readyzRoute,
  openApiDocumentRoute,
] as const;

export const openApiDocumentConfig = {
  openapi: "3.1.0",
  info: { title: "Resolay API", version: "1" },
} satisfies Parameters<OpenApiGeneratorV31["generateDocument"]>[0];

export function openApiDocument(): ReturnType<
  OpenApiGeneratorV31["generateDocument"]
> {
  const registry = new OpenAPIRegistry();
  for (const route of contractRoutes) registry.registerPath(route);
  return new OpenApiGeneratorV31(registry.definitions).generateDocument(
    openApiDocumentConfig,
  );
}
