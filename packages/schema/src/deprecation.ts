import type { z } from "@hono/zod-openapi";

export const deprecationPrefix = "Deprecated:";

export function deprecationReason(replacement: string): string {
  return `${deprecationPrefix} use \`${replacement}\` instead.`;
}

export function deprecated<Schema extends z.ZodType>(
  schema: Schema,
  replacement: string,
): Schema {
  const description = deprecationReason(replacement);
  return schema
    .openapi({ deprecated: true, description, param: { deprecated: true } })
    .meta({ deprecated: true, description });
}

export function deprecatedOperation(replacement: string): {
  deprecated: true;
  description: string;
} {
  return { deprecated: true, description: deprecationReason(replacement) };
}
