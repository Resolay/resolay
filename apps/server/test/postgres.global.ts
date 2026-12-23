import { type AddressInfo, createServer } from "node:net";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { migrateUnderLock } from "../src/db/migrations.ts";
import {
  clusterMaxConnections,
  clusterSetupConnections,
  superuserReservedConnections,
} from "./connection-budget.ts";
import { startOwnedCluster } from "./owned-cluster.ts";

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
  const cluster = await startOwnedCluster({
    purpose: "test",
    port,
    database: templateDatabase,
    postgresFlags: [
      "-c",
      `max_connections=${maxConnections}`,
      "-c",
      `superuser_reserved_connections=${superuserReservedConnections}`,
      "-c",
      `client_connection_check_interval=${clientConnectionCheckIntervalMs}`,
    ],
  });
  const adminUrl = `postgres://resolay:resolay@localhost:${port}/postgres`;
  try {
    const template = new pg.Pool({
      max: clusterSetupConnections,
      connectionString: adminUrl.replace(/\/postgres$/, `/${templateDatabase}`),
    });
    await migrateUnderLock(template).finally(() => template.end());
    project.provide("postgresAdminUrl", adminUrl);
  } catch (error) {
    await cluster.stop().catch(() => {});
    throw error;
  }
  return cluster.stop;
}
