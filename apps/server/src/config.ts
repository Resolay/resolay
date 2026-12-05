import { z } from "zod";

const Environment = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  RESOLAY_PUBLIC_URL: z.url({ protocol: /^https?$/ }),
  RESOLAY_SETUP_TOKEN: z.string().min(16).optional(),
  RESOLAY_MIGRATE: z.enum(["on", "off"]).default("on"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

export type Config = {
  databaseUrl: string;
  publicUrl: URL;
  setupToken: string | null;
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
    publicUrl: new URL(parsed.data.RESOLAY_PUBLIC_URL),
    setupToken: parsed.data.RESOLAY_SETUP_TOKEN ?? null,
    migrateOnStart: parsed.data.RESOLAY_MIGRATE === "on",
    port: parsed.data.PORT,
  };
}
