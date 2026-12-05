import { serve as serveHttp } from "@hono/node-server";
import pg from "pg";
import { prepareSetup } from "./auth/setup.ts";
import type { Config } from "./config.ts";
import { database } from "./db/client.ts";
import { migrateUnderLock } from "./db/migrations.ts";
import { createApp } from "./http/app.ts";

export function setupUrl(publicUrl: URL, token: string): string {
  return new URL(`/setup#token=${token}`, publicUrl).toString();
}

const databaseConnectTimeoutMs = 5_000;

export async function serve(config: Config): Promise<void> {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: databaseConnectTimeoutMs,
  });
  const db = database(pool);
  if (config.migrateOnStart) await migrateUnderLock(pool);

  const token = await prepareSetup(db, config.setupToken);
  if (token) {
    const shown = config.setupToken
      ? `${new URL("/setup", config.publicUrl)} with the token from RESOLAY_SETUP_TOKEN`
      : setupUrl(config.publicUrl, token);
    process.stdout.write(`Setup: ${shown}\n`);
  }

  const server = serveHttp({
    fetch: createApp({
      pool,
      db,
      publicUrl: config.publicUrl,
      trustedProxies: config.trustedProxies,
    }).fetch,
    port: config.port,
  });
  process.stdout.write(`Listening on port ${config.port}\n`);

  const shutDown = () => {
    server.close(() => void pool.end());
  };
  process.once("SIGTERM", shutDown);
  process.once("SIGINT", shutDown);
}
