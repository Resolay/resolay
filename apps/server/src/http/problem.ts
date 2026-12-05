import type { Hook } from "@hono/zod-openapi";
import {
  type ProblemSlug,
  type ProblemType,
  problemCatalog,
  problemMediaType,
  problemType,
  type RequestPart,
  type ValidationProblem,
} from "@resolay/schema";
import type { Context, TypedResponse } from "hono";
import type { JSONParsed } from "hono/utils/types";
import type { ZodError } from "zod";
import type { AppEnv } from "./caller.ts";

const problemHeaders = { "content-type": problemMediaType };

type StatusOf<Slug extends ProblemSlug> =
  (typeof problemCatalog)[Slug]["status"];

type ProblemBody<Slug extends ProblemSlug> = {
  type: ProblemType<Slug>;
  title: string;
  status: StatusOf<Slug>;
};

export function problemBody<Slug extends ProblemSlug>(
  slug: Slug,
): ProblemBody<Slug> {
  const { status, title } = problemCatalog[slug];
  return { type: problemType(slug), title, status: status as StatusOf<Slug> };
}

export function problem<
  Slug extends ProblemSlug,
  Extra extends Record<string, unknown> = Record<never, never>,
>(
  c: Context,
  slug: Slug,
  extra: Extra = {} as Extra,
): Response &
  TypedResponse<JSONParsed<ProblemBody<Slug> & Extra>, StatusOf<Slug>, "json"> {
  const body: ProblemBody<Slug> & Extra = { ...problemBody(slug), ...extra };
  return c.json(body, body.status, problemHeaders);
}

const requestPartOfTarget: Record<string, RequestPart> = {
  json: "body",
  form: "body",
  query: "query",
  param: "path",
  header: "header",
  cookie: "cookie",
};

export function jsonPointer(path: readonly PropertyKey[]): string {
  return path
    .map((key) => `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`)
    .join("");
}

export function validationProblem(
  target: string,
  error: ZodError,
): ValidationProblem {
  return {
    ...problemBody("validation"),
    errors: error.issues.map((issue) => ({
      in: requestPartOfTarget[target] ?? "body",
      pointer: jsonPointer(issue.path),
      detail: issue.message,
    })),
  };
}

export const validationHook: Hook<unknown, AppEnv, string, unknown> = (
  result,
  c,
) => {
  if (result.success) return;
  return c.json(
    validationProblem(result.target, result.error),
    400,
    problemHeaders,
  );
};
