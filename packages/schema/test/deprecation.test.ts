import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
} from "@asteasolutions/zod-to-openapi";
import { createRoute, z } from "@hono/zod-openapi";
import { expect, test } from "vitest";
import { deprecated } from "../src/deprecation.ts";

const listThingsRoute = createRoute({
  method: "get",
  path: "/api/v1/things",
  operationId: "listThings",
  request: {
    query: z.object({
      search: z.string().optional(),
      q: deprecated(z.string().optional(), "search"),
    }),
  },
  responses: {
    200: { description: "The things." },
  },
});

function listThingsOperation() {
  const registry = new OpenAPIRegistry();
  registry.registerPath(listThingsRoute);
  const document = new OpenApiGeneratorV31(
    registry.definitions,
  ).generateDocument({
    openapi: "3.1.0",
    info: { title: "Things", version: "1" },
  });
  return document.paths?.["/api/v1/things"]?.get;
}

test("a deprecated parameter is marked deprecated with its reason as the description", () => {
  expect(listThingsOperation()?.parameters).toEqual([
    {
      name: "search",
      in: "query",
      required: false,
      schema: { type: "string" },
    },
    {
      name: "q",
      in: "query",
      required: false,
      deprecated: true,
      description: "Deprecated: use `search` instead.",
      schema: {
        type: "string",
        deprecated: true,
        description: "Deprecated: use `search` instead.",
      },
    },
  ]);
});

test("a deprecated tool parameter is marked deprecated in the tool's input JSON schema", () => {
  expect(
    z.toJSONSchema(
      z.object({ q: deprecated(z.string().optional(), "search") }),
      { io: "input" },
    ),
  ).toMatchObject({
    properties: {
      q: {
        type: "string",
        deprecated: true,
        description: "Deprecated: use `search` instead.",
      },
    },
  });
});
