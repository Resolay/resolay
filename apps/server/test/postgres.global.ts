import { type AddressInfo, createServer } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { migrateUnderLock } from "../src/db/migrations.ts";
import {
  clusterMaxConnections,
  clusterSetupConnections,
  superuserReservedConnections,
} from "./connection-budget.ts";
import {
  type Own,
  ownPostgres,
  startRun,
  temporaryDirectory,
} from "./owned.ts";

export const templateDatabase = "resolay_template";
const clientConnectionCheckIntervalMs = 100;

declare module "vitest" {
  export interface ProvidedContext {
    postgresAdminUrl: string;
    runDirectory: string;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function startCluster(
  project: TestProject,
  own: Own,
  runDirectory: string,
) {
  const port = await freePort();
  const maxConnections = clusterMaxConnections(project.config.maxWorkers);
  const cluster = new EmbeddedPostgres({
    databaseDir: temporaryDirectory(own, runDirectory, "postgres-"),
    user: "resolay",
    password: "resolay",
    port,
    initdbFlags: [
      "--encoding=UTF8",
      "--locale=C",
      "--locale-provider=builtin",
      "--builtin-locale=C.UTF-8",
    ],
    postgresFlags: [
      "-c",
      `max_connections=${maxConnections}`,
      "-c",
      `superuser_reserved_connections=${superuserReservedConnections}`,
      "-c",
      `client_connection_check_interval=${clientConnectionCheckIntervalMs}`,
    ],
    onLog: () => {},
  });
  await cluster.initialise();
  await cluster.start();
  ownPostgres(own, cluster);
  const adminUrl = `postgres://resolay:resolay@localhost:${port}/postgres`;
  await cluster.createDatabase(templateDatabase);
  const template = new pg.Pool({
    max: clusterSetupConnections,
    connectionString: adminUrl.replace(/\/postgres$/, `/${templateDatabase}`),
  });
  await migrateUnderLock(template);
  await template.end();
  project.provide("postgresAdminUrl", adminUrl);
  project.provide("runDirectory", runDirectory);
}

export default function startPostgres(project: TestProject) {
  return startRun(
    "resolay-test-",
    { signals: ["SIGINT", "SIGTERM"], tearsDownOnSignal: false },
    (own, runDirectory) => startCluster(project, own, runDirectory),
  );
}
