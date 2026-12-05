import { serve as serveHttp } from "@hono/node-server";
import pg from "pg";
import type { Config } from "./config.ts";
import { migrateUnderLock } from "./db/migrations.ts";
import { createApp } from "./http/app.ts";

export async function serve(config: Config): Promise<void> {
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  if (config.migrateOnStart) await migrateUnderLock(pool);

  const server = serveHttp({
    fetch: createApp({ pool }).fetch,
    port: config.port,
  });
  process.stdout.write(`Listening on port ${config.port}\n`);

  const shutDown = () => {
    server.close(() => void pool.end());
  };
  process.once("SIGTERM", shutDown);
  process.once("SIGINT", shutDown);
}
