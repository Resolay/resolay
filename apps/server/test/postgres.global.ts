import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { migrateUnderLock } from "../src/db/migrations.ts";

export const templateDatabase = "resolay_template";

declare module "vitest" {
  export interface ProvidedContext {
    postgresAdminUrl: string;
  }
}

export default async function startPostgres(project: TestProject) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const cluster = new EmbeddedPostgres({
    databaseDir: mkdtempSync(join(tmpdir(), "resolay-test-")),
    user: "resolay",
    password: "resolay",
    port,
    persistent: false,
    onLog: () => {},
  });
  await cluster.initialise();
  await cluster.start();
  const adminUrl = `postgres://resolay:resolay@localhost:${port}/postgres`;
  await cluster.createDatabase(templateDatabase);
  const template = new pg.Pool({
    connectionString: adminUrl.replace(/\/postgres$/, `/${templateDatabase}`),
  });
  await migrateUnderLock(template);
  await template.end();
  project.provide("postgresAdminUrl", adminUrl);
  return () => cluster.stop();
}
