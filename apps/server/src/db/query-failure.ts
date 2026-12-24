import { DrizzleQueryError } from "drizzle-orm";
import pg from "pg";

export function queryFailure(error: unknown): string | undefined {
  if (!(error instanceof DrizzleQueryError)) return undefined;
  const { query, message, stack, cause } = error;
  const { code, constraint } = (cause ?? {}) as {
    code?: string;
    constraint?: string;
  };
  const lines = [
    `Failed query: ${query}`,
    ...(cause instanceof pg.DatabaseError ? [] : [`cause: ${cause}`]),
    ...(code ? [`code: ${code}`] : []),
    ...(constraint ? [`constraint: ${constraint}`] : []),
  ];
  return lines.join("\n") + (stack?.split(message)[1] ?? "");
}
