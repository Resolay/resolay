import { randomBytes } from "node:crypto";
import pg from "pg";

export function postgresServerIn(env: NodeJS.ProcessEnv): string | undefined {
  return env.RESOLAY_E2E_POSTGRES_URL || undefined;
}

export async function stoppedIfItFails<Started>(
  database: { stop: () => Promise<unknown> },
  start: () => Promise<Started>,
): Promise<Started> {
  try {
    return await start();
  } catch (failure) {
    await database.stop().catch((stopFailure) => console.error(stopFailure));
    throw failure;
  }
}

export type InstanceDatabase = {
  name: string;
  url: string;
  create: string;
  drop: string;
};

export function instanceDatabase(
  serverUrl: string,
  name = `resolay_e2e_${randomBytes(8).toString("hex")}`,
): InstanceDatabase {
  const url = new URL(serverUrl);
  url.pathname = `/${encodeURIComponent(name)}`;
  const identifier = pg.escapeIdentifier(name);
  return {
    name,
    url: url.href,
    create: `CREATE DATABASE ${identifier}`,
    drop: `DROP DATABASE IF EXISTS ${identifier} WITH (FORCE)`,
  };
}

async function runOnServer(serverUrl: string, statement: string) {
  const client = new pg.Client({ connectionString: serverUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

export async function startInstanceDatabase(serverUrl: string) {
  const database = instanceDatabase(serverUrl);
  await runOnServer(serverUrl, database.create);
  return {
    url: database.url,
    stop: () => runOnServer(serverUrl, database.drop),
  };
}
