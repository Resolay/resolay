import { mkdtempSync, renameSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { migrateUnderLock } from "../src/db/migrations.ts";
import {
  clusterMaxConnections,
  clusterSetupConnections,
  superuserReservedConnections,
} from "./connection-budget.ts";

export const templateDatabase = "resolay_template";
const clientConnectionCheckIntervalMs = 100;

declare module "vitest" {
  export interface ProvidedContext {
    postgresAdminUrl: string;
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

export default async function startPostgres(project: TestProject) {
  const port = await freePort();
  const maxConnections = clusterMaxConnections(project.config.maxWorkers);
  const disposable =
    process.env.CI === "true" &&
    process.env.RUNNER_ENVIRONMENT === "github-hosted";
  const databaseDir = mkdtempSync(join(tmpdir(), "resolay-test-"));
  const cluster = new EmbeddedPostgres({
    databaseDir,
    user: "resolay",
    password: "resolay",
    port,
    persistent: disposable,
    initdbFlags: [
      "--encoding=UTF8",
      "--locale=C",
      "--locale-provider=builtin",
      "--builtin-locale=C.UTF-8",
    ],
    postgresFlags: [
      "-c",
      "fsync=off",
      "-c",
      "unix_socket_directories=",
      "-c",
      "dynamic_shared_memory_type=mmap",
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
  const adminUrl = `postgres://resolay:resolay@localhost:${port}/postgres`;
  await cluster.createDatabase(templateDatabase);
  const template = new pg.Pool({
    max: clusterSetupConnections,
    connectionString: adminUrl.replace(/\/postgres$/, `/${templateDatabase}`),
  });
  await migrateUnderLock(template);
  await template.end();
  project.provide("postgresAdminUrl", adminUrl);
  return async () => {
    await cluster.stop();
    if (disposable)
      renameSync(databaseDir, join(homedir(), basename(databaseDir)));
  };
}
