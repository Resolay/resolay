import { z } from "zod";

const Environment = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  RESOLAY_MIGRATE: z.enum(["on", "off"]).default("on"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

export type Config = {
  databaseUrl: string;
  migrateOnStart: boolean;
  port: number;
};

export function parseConfig(environment: NodeJS.ProcessEnv): Config {
  const parsed = Environment.safeParse(environment);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  return {
    databaseUrl: parsed.data.DATABASE_URL,
    migrateOnStart: parsed.data.RESOLAY_MIGRATE === "on",
    port: parsed.data.PORT,
  };
}
