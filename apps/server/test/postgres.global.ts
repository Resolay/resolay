import { mkdtempSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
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

const connectionsPerWorker = 50;

export default async function startPostgres(project: TestProject) {
  const port = await freePort();
  const maxConnections = Math.max(
    100,
    connectionsPerWorker * project.globalConfig.maxWorkers,
  );
  const cluster = new EmbeddedPostgres({
    databaseDir: mkdtempSync(join(tmpdir(), "resolay-test-")),
    user: "resolay",
    password: "resolay",
    port,
    persistent: false,
    initdbFlags: [
      "--encoding=UTF8",
      "--locale=C",
      "--locale-provider=builtin",
      "--builtin-locale=C.UTF-8",
    ],
    postgresFlags: ["-c", `max_connections=${maxConnections}`],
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
  const probe = new pg.Client({
    connectionString: adminUrl,
    application_name: "peak-probe",
  });
  await probe.connect();
  let running = true;
  let peak = 0;
  let crowded = 0;
  let peakRows: unknown[] = [];
  const histogram = new Map<number, number>();
  const loop = (async () => {
    while (running) {
      const { rows } = await probe.query(
        `select coalesce(nullif(application_name, ''), '?') as app, state, count(*)::int as n
         from pg_stat_activity where backend_type = 'client backend'
         group by 1, 2 order by 3 desc`,
      );
      const total = rows.reduce(
        (sum: number, row: { n: number }) => sum + row.n,
        0,
      );
      const bucket = Math.floor(total / 10) * 10;
      histogram.set(bucket, (histogram.get(bucket) ?? 0) + 1);
      if (total > peak) {
        peak = total;
        peakRows = rows;
      }
      if (total >= 60 && crowded < 40) {
        crowded += 1;
        console.error(
          "peak-probe crowded",
          new Date().toISOString(),
          total,
          JSON.stringify(rows),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })().catch((error) => console.error("peak-probe failed", error));
  return async () => {
    running = false;
    await loop;
    await probe.end();
    console.error(
      "peak-probe",
      JSON.stringify({
        maxConnections,
        globalMaxWorkers: project.globalConfig.maxWorkers,
        projectMaxWorkers: project.config.maxWorkers,
        peak,
        histogram: [...histogram].sort((a, b) => a[0] - b[0]),
        peakRows,
      }),
    );
    await cluster.stop();
  };
}
