import { z } from "@hono/zod-openapi";

export function teamAlias<Schema extends z.ZodType>(
  schema: Schema,
  legacy: string,
  twin: string,
  nested?: string,
) {
  const scope = nested === undefined ? [] : [nested];
  const legacyPath = [...scope, legacy];
  return z.unknown().transform((value, context): z.output<Schema> => {
    const record = isRecord(value) ? value : undefined;
    const fields = nested === undefined ? record : record?.[nested];
    const aliasSent = isRecord(fields) && Object.hasOwn(fields, twin);
    let input = value;
    if (aliasSent) {
      if (Object.hasOwn(fields, legacy)) {
        const second = Object.keys(fields).findLast(
          (name) => name === legacy || name === twin,
        );
        context.addIssue({
          code: "custom",
          path: [...scope, second ?? twin],
          message: `Use either ${twin} or ${legacy}.`,
        });
        return z.NEVER;
      }
      const { [twin]: alias, ...rest } = fields;
      const normalized = { ...rest, [legacy]: alias };
      input =
        nested === undefined ? normalized : { ...record, [nested]: normalized };
    }
    const parsed = schema.safeParse(input);
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues) {
      const path =
        aliasSent &&
        legacyPath.every((name, index) => issue.path[index] === name)
          ? [...scope, twin, ...issue.path.slice(legacyPath.length)]
          : issue.path;
      const located = { ...issue, path };
      context.addIssue({
        ...(aliasSent ? namingAlias(located, scope, legacy, twin) : located),
      });
    }
    return z.NEVER;
  });
}

function namingAlias(
  issue: z.core.$ZodIssue,
  scope: string[],
  legacy: string,
  twin: string,
) {
  if (
    issue.code !== "unrecognized_keys" ||
    issue.path.join() !== scope.join() ||
    !issue.keys.includes(legacy)
  ) {
    return issue;
  }
  return {
    ...issue,
    message: issue.message.replace(`"${legacy}"`, `"${twin}"`),
    path: issue.keys.length === 1 ? [...scope, twin] : issue.path,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
