import { z } from "@hono/zod-openapi";

export function fromYearOne<T extends z.ZodType<string>>(schema: T) {
  return schema.refine(
    (value) => !(new Date(value).getUTCFullYear() < 1),
    "Enter a year from 0001 onward.",
  );
}

export const Instant = fromYearOne(z.iso.datetime({ offset: true }));
