import { z } from "@hono/zod-openapi";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { IdempotencyKey } from "./tasks.ts";

export const planning = { tags: ["Planning"], security: authenticated };

export const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});

export const answer = <Schema extends z.ZodType>(
  description: string,
  schema: Schema,
) => ({
  description,
  headers: {
    ETag: {
      description: "The `etag` of the body.",
      schema: { type: "string" as const },
    },
  },
  ...json(schema),
});

export const refusals = (notFound: string) => ({
  400: validationResponse,
  401: unauthenticatedResponse,
  403: missingScopeResponse,
  404: problemResponse(notFound),
  503: problemResponse("planning-suspended"),
});

export const writeHeaders = (
  parent: "initiative" | "milestone" | "commitment" | "project" | "task",
  etagDescription: string,
) =>
  z.object({
    "idempotency-key": IdempotencyKey.regex(/^[\x20-\x7e]+$/).openapi({
      description: `Repeat the same request within 24 hours to get the ${parent} as it is now with \`Idempotency-Replayed: true\`, or 404 when you can no longer open it.`,
    }),
    "if-match": z
      .string()
      .regex(/^"[^"]+"$/)
      .openapi({ description: etagDescription }),
  });

export const writeRefusals = (readAgain: string, invalid: string) => ({
  409: problemResponse("idempotency-key-in-use"),
  412: problemResponse(
    `precondition-failed, without a version. ${readAgain} again before you decide.`,
  ),
  422: problemResponse(`${invalid} or idempotency-key-reused`),
});
