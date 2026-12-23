import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readyVariable } from "../../../server/test/ended-run.ts";
import { temporaryDirectory } from "../../../server/test/owned.ts";
import { runDirectory, setupToken } from "../instance.ts";
import { claimPort, startInstance } from "../start-instance.ts";
import { test } from "../test.ts";

test("passes", ({ own }) => {
  temporaryDirectory(own, runDirectory(), "case-");
});

test("waits", async ({ own }) => {
  temporaryDirectory(own, runDirectory(), "case-");
  const port = await claimPort(0);
  const publicUrl = new URL(`http://127.0.0.1:${port}`);
  const instance = await startInstance({ port, publicUrl, setupToken });
  own("the instance", instance.stop);
  writeFileSync(process.env[readyVariable] as string, "");
  await new Promise(() => {});
});

test("leaves a file", () => {
  writeFileSync(join(runDirectory(), "left-behind"), "");
  throw new Error("the case fails");
});
