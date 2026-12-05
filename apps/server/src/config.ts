import { z } from "zod";
import {
  parseTrustedProxies,
  type TrustedProxies,
} from "./http/client-address.ts";

const unsetWhenEmpty = <Schema extends z.ZodType>(schema: Schema) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema);

const Environment = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  RESOLAY_PUBLIC_URL: z.url({ protocol: /^https?$/ }),
  RESOLAY_SETUP_TOKEN: unsetWhenEmpty(z.string().min(16).optional()),
  RESOLAY_TRUSTED_PROXIES: z.string().optional(),
  RESOLAY_MIGRATE: z.enum(["on", "off"]).default("on"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

export type Config = {
  databaseUrl: string;
  publicUrl: URL;
  setupToken: string | null;
  trustedProxies: TrustedProxies;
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
    trustedProxies: parseTrustedProxies(parsed.data.RESOLAY_TRUSTED_PROXIES),
    migrateOnStart: parsed.data.RESOLAY_MIGRATE === "on",
    port: parsed.data.PORT,
  };
}
