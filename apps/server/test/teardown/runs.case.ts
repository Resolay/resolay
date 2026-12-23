import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inject, test } from "vitest";
import { createDatabase } from "../database.ts";
import { readyVariable } from "../ended-run.ts";
import { testDirectory } from "../temporary-directory.ts";

test("passes", async () => {
  await createDatabase();
  testDirectory("case-");
});

test("waits", { timeout: 60_000 }, async () => {
  await createDatabase();
  testDirectory("case-");
  writeFileSync(process.env[readyVariable] as string, "");
  await new Promise(() => {});
});

test("leaves a file", () => {
  writeFileSync(join(inject("runDirectory"), "left-behind"), "");
  throw new Error("the case fails");
});

test("loses Postgres", () => {
  const [postgres] = readdirSync(inject("runDirectory")) as [string];
  const pidFile = join(inject("runDirectory"), postgres, "postmaster.pid");
  process.kill(Number.parseInt(readFileSync(pidFile, "utf8"), 10), "SIGQUIT");
});
