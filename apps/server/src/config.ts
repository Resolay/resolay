import { z } from "zod";
import { isLoopback } from "./auth/oauth/redirect-uri.ts";
import type { DatabaseConnectRetry } from "./db/startup-connection.ts";
import {
  type EgressAllowList,
  EgressConfigError,
  parseEgressAllow,
} from "./events/egress.ts";
import {
  parseTrustedProxies,
  type TrustedProxies,
} from "./http/client-address.ts";
import { parseSecretKey, type SecretKey } from "./secret-box.ts";

const unsetWhenEmpty = <Schema extends z.ZodType>(schema: Schema) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema);

const Role = z.enum(["all", "api", "worker"]);
export type Role = z.infer<typeof Role>;

const Environment = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  RESOLAY_PUBLIC_URL: z.url({ protocol: /^https?$/ }),
  RESOLAY_SECRET_KEY: z.string({
    error:
      "Set it to 32 random bytes in base64, for example from `openssl rand -base64 32`.",
  }),
  RESOLAY_SETUP_TOKEN: unsetWhenEmpty(z.string().min(16).optional()),
  RESOLAY_TRUSTED_PROXIES: z.string().optional(),
  RESOLAY_ROLE: unsetWhenEmpty(Role.default("all")),
  RESOLAY_EGRESS_ALLOW: z.string().optional(),
  RESOLAY_MIGRATE: z.enum(["on", "off"]).default("on"),
  RESOLAY_DATABASE_CONNECT_ATTEMPTS: unsetWhenEmpty(
    z.coerce.number().int().min(1).max(100).default(10),
  ),
  RESOLAY_DATABASE_CONNECT_WAIT_SECONDS: unsetWhenEmpty(
    z.coerce.number().min(0).max(60).default(2),
  ),
  RESOLAY_SMTP_URL: unsetWhenEmpty(
    z
      .url({
        protocol: /^smtps?$/,
        error: "Set it to an smtp:// or smtps:// URL.",
      })
      .optional(),
  ),
  RESOLAY_EMAIL_FROM: unsetWhenEmpty(z.string().trim().min(1).optional()),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

export const environmentVariables = Object.keys(Environment.shape);

export type EmailConfig = { smtpUrl: URL; from: string };

export type Config = {
  databaseUrl: string;
  publicUrl: URL;
  secretKey: SecretKey;
  setupToken: string | null;
  trustedProxies: TrustedProxies;
  role: Role;
  egressAllow: EgressAllowList;
  migrateOnStart: boolean;
  databaseConnectRetry: DatabaseConnectRetry;
  email: EmailConfig | null;
  oauthSignIn: boolean;
  port: number;
};

export function offersOAuthSignIn(publicUrl: URL): boolean {
  return publicUrl.protocol === "https:" || isLoopback(publicUrl);
}

function emailConfigOf(
  smtpUrl: string | undefined,
  from: string | undefined,
): EmailConfig | null {
  if (smtpUrl === undefined && from === undefined) return null;
  if (smtpUrl === undefined) {
    throw new Error(
      "Invalid configuration: RESOLAY_SMTP_URL is missing. Email needs it with RESOLAY_EMAIL_FROM.",
    );
  }
  if (from === undefined) {
    throw new Error(
      "Invalid configuration: RESOLAY_EMAIL_FROM is missing. Email needs it with RESOLAY_SMTP_URL.",
    );
  }
  return { smtpUrl: new URL(smtpUrl), from };
}

export function parseConfig(environment: NodeJS.ProcessEnv): Config {
  const parsed = Environment.safeParse(environment);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const secretKey = parseSecretKey(parsed.data.RESOLAY_SECRET_KEY);
  if (!secretKey) {
    throw new Error(
      "Invalid configuration: RESOLAY_SECRET_KEY must be 32 bytes in base64.",
    );
  }
  let egressAllow: EgressAllowList;
  try {
    egressAllow = parseEgressAllow(parsed.data.RESOLAY_EGRESS_ALLOW);
  } catch (error) {
    if (error instanceof EgressConfigError) {
      throw new Error(`Invalid configuration: ${error.message}`);
    }
    throw error;
  }
  const publicUrl = new URL(parsed.data.RESOLAY_PUBLIC_URL);
  return {
    databaseUrl: parsed.data.DATABASE_URL,
    publicUrl,
    secretKey,
    setupToken: parsed.data.RESOLAY_SETUP_TOKEN ?? null,
    trustedProxies: parseTrustedProxies(parsed.data.RESOLAY_TRUSTED_PROXIES),
    role: parsed.data.RESOLAY_ROLE,
    egressAllow,
    migrateOnStart: parsed.data.RESOLAY_MIGRATE === "on",
    databaseConnectRetry: {
      attempts: parsed.data.RESOLAY_DATABASE_CONNECT_ATTEMPTS,
      waitSeconds: parsed.data.RESOLAY_DATABASE_CONNECT_WAIT_SECONDS,
    },
    email: emailConfigOf(
      parsed.data.RESOLAY_SMTP_URL,
      parsed.data.RESOLAY_EMAIL_FROM,
    ),
    oauthSignIn: offersOAuthSignIn(publicUrl),
    port: parsed.data.PORT,
  };
}

export function retiredVariableWarnings(
  environment: NodeJS.ProcessEnv,
): string[] {
  return environment.RESOLAY_OAUTH_CLIENT_REGISTRATION === undefined
    ? []
    : [
        "RESOLAY_OAUTH_CLIENT_REGISTRATION is no longer read. Dynamic client registration is a workspace setting: Settings > API > OAuth clients.",
      ];
}
