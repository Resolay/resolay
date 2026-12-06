import type { Hook } from "@hono/zod-openapi";
import {
  type ProblemSlug,
  type ProblemStatus,
  type ProblemType,
  problemCatalog,
  problemMediaType,
  problemStatus,
  problemType,
  type RequestPart,
  type ValidationProblem,
} from "@resolay/schema";
import type { Context, TypedResponse } from "hono";
import type { JSONParsed } from "hono/utils/types";
import type { ZodError } from "zod";
import type { AppEnv } from "./caller.ts";

const problemHeaders = { "content-type": problemMediaType };

type ProblemBody<Slug extends ProblemSlug> = {
  type: ProblemType<Slug>;
  title: string;
  status: ProblemStatus<Slug>;
};

export type ProblemResponse<Slug extends ProblemSlug, Extra> = Response &
  TypedResponse<
    JSONParsed<ProblemBody<Slug> & Extra>,
    ProblemStatus<Slug>,
    "json"
  >;

export function problemBody<Slug extends ProblemSlug>(
  slug: Slug,
): ProblemBody<Slug> {
  return {
    type: problemType(slug),
    title: problemCatalog[slug].title,
    status: problemStatus(slug),
  };
}

export function problem<Slug extends ProblemSlug>(
  c: Context,
  slug: Slug,
): ProblemResponse<Slug, Record<never, never>>;
export function problem<
  Slug extends ProblemSlug,
  Extra extends Record<string, unknown>,
>(c: Context, slug: Slug, extra: Extra): ProblemResponse<Slug, Extra>;
export function problem(
  c: Context,
  slug: ProblemSlug,
  extra: Record<string, unknown> = {},
): Response {
  return c.json(
    { ...problemBody(slug), ...extra },
    problemStatus(slug),
    problemHeaders,
  );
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
