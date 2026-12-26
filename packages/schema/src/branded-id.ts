import { z } from "@hono/zod-openapi";

export const brandedId = <Name extends string>(name: Name) =>
  z.uuid().toLowerCase().openapi(name).brand<Name>();
