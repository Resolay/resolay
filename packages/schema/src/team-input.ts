import { z } from "@hono/zod-openapi";

export function teamAlias<Schema extends z.ZodType>(
  schema: Schema,
  legacy: string,
  twin: string,
  nested?: string,
) {
  const normalized = z.preprocess((value, context) => {
    if (!isRecord(value)) return value;
    const fields = nested === undefined ? value : value[nested];
    if (!isRecord(fields) || !Object.hasOwn(fields, twin)) return value;
    if (Object.hasOwn(fields, legacy)) {
      const second = Object.keys(fields).findLast(
        (name) => name === legacy || name === twin,
      );
      context.addIssue({
        code: "custom",
        path: [...(nested === undefined ? [] : [nested]), second ?? twin],
        message: `Use either ${twin} or ${legacy}.`,
      });
      return z.NEVER;
    }
    const { [twin]: alias, ...rest } = fields;
    const normalized = { ...rest, [legacy]: alias };
    return nested === undefined
      ? normalized
      : { ...value, [nested]: normalized };
  }, schema);
  return z.unknown().transform((value, context): z.output<Schema> => {
    const parsed = normalized.safeParse(value);
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues) context.addIssue({ ...issue });
    return z.NEVER;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
