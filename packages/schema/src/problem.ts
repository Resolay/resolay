import { z } from "@hono/zod-openapi";

export const problemCatalog = {
  validation: { status: 400, title: "Request validation failed" },
  "database-unavailable": { status: 503, title: "Database unavailable" },
  "migrations-pending": { status: 503, title: "Database migrations pending" },
} as const;

export type ProblemSlug = keyof typeof problemCatalog;

export type ProblemType<Slug extends ProblemSlug = ProblemSlug> =
  `urn:resolay:problem:${Slug}`;

export const problemMediaType = "application/problem+json";

export function problemType<Slug extends ProblemSlug>(
  slug: Slug,
): ProblemType<Slug> {
  return `urn:resolay:problem:${slug}`;
}

function problemFields<Slug extends ProblemSlug>(slug: Slug) {
  return z.object({
    type: z.literal(problemType(slug)),
    title: z.string(),
    status: z.literal(
      problemCatalog[slug].status as (typeof problemCatalog)[Slug]["status"],
    ),
    detail: z.string().optional(),
  });
}

export const RequestPart = z
  .enum(["body", "query", "path", "header", "cookie"])
  .openapi("RequestPart");
export type RequestPart = z.infer<typeof RequestPart>;

export const ValidationIssue = z
  .object({
    in: RequestPart,
    pointer: z.string().openapi({ example: "/title" }),
    detail: z.string(),
  })
  .openapi("ValidationIssue");
export type ValidationIssue = z.infer<typeof ValidationIssue>;

export const ValidationProblem = problemFields("validation")
  .extend({ errors: z.array(ValidationIssue) })
  .openapi("ValidationProblem");
export type ValidationProblem = z.infer<typeof ValidationProblem>;

export const DatabaseUnavailableProblem = problemFields(
  "database-unavailable",
).openapi("DatabaseUnavailableProblem");
export type DatabaseUnavailableProblem = z.infer<
  typeof DatabaseUnavailableProblem
>;

export const MigrationsPendingProblem = problemFields("migrations-pending")
  .extend({ pendingMigrations: z.array(z.string()) })
  .openapi("MigrationsPendingProblem");
export type MigrationsPendingProblem = z.infer<typeof MigrationsPendingProblem>;
