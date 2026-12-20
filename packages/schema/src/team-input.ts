import { z } from "@hono/zod-openapi";

export function teamInput<Schema extends z.ZodType>(
  schema: Schema,
  legacy: string,
  twin: string,
) {
  const preprocess = z.preprocess((value, context) => {
    if (value !== null && typeof value === "object") {
      const [, second] = Object.entries(value).filter(
        ([key, field]) =>
          (key === legacy || key === twin) && field !== undefined,
      );
      if (second) {
        context.addIssue({
          code: "custom",
          path: [second[0]],
          message: `Use either ${twin} or ${legacy}.`,
        });
        return z.NEVER;
      }
    }
    return value;
  }, schema);
  return preprocess as unknown as z.ZodType<z.output<Schema>, z.input<Schema>> &
    z.ZodPipe;
}
