import {
  type Problem,
  type ProblemSlug,
  problemCatalog,
  problemType,
} from "@resolay/schema";

const problemSlugs = Object.keys(problemCatalog) as ProblemSlug[];

function slugOf(type: string): ProblemSlug | null {
  return problemSlugs.find((slug) => problemType(slug) === type) ?? null;
}

export class ProblemError extends Error {
  readonly problem: Problem;
  readonly status: number;
  readonly slug: ProblemSlug | null;
  readonly retryAfterSeconds: number | null;

  constructor(problem: Problem, retryAfterSeconds: number | null = null) {
    super(problem.detail ?? problem.title);
    this.name = "ProblemError";
    this.problem = problem;
    this.status = problem.status;
    this.slug = slugOf(problem.type);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function isProblem(
  error: unknown,
  slug?: ProblemSlug,
): error is ProblemError {
  return (
    error instanceof ProblemError && (slug === undefined || error.slug === slug)
  );
}
