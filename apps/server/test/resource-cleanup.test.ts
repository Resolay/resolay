import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  createSandbox,
  nothing,
  postmastersIn,
  type Run,
  reachesItsTests,
  type Sandbox,
  startRunner,
  temporaryNamesDuring,
  whatIsLeftIn,
} from "./cleanup-sandbox.ts";

const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const vitestEntry = join(
  dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);
const runTimeoutMs = 120_000;

function sandbox(): Sandbox {
  const box = createSandbox();
  onTestFinished(box.remove);
  return box;
}

function startRun(
  box: Sandbox,
  scenario: "pass" | "fail" | "hold",
  runnerArguments: string[] = [],
): Run {
  return startRunner(
    box,
    scenario,
    [
      vitestEntry,
      "run",
      "--config",
      "test/cleanup-run/vitest.config.ts",
      ...runnerArguments,
    ],
    { cwd: serverRoot },
  );
}

async function holdingRun(box: Sandbox): Promise<Run> {
  const run = startRun(box, "hold");
  expect(await reachesItsTests(box, run, runTimeoutMs), run.output()).toBe(
    true,
  );
  expect(postmastersIn(box)).toHaveLength(1);
  return run;
}

describe.skipIf(process.platform !== "linux")(
  "a server test run releases its cluster",
  { timeout: runTimeoutMs },
  () => {
    test("when a test fails, and keeps every temporary file in one directory until then", async () => {
      const box = sandbox();
      const run = startRun(box, "fail");
      const itsOwnDirectoryAndNothingElse = 1;
      expect(await temporaryNamesDuring(box, run)).toHaveLength(
        itsOwnDirectoryAndNothingElse,
      );
      expect(run.process.exitCode, run.output()).toBe(1);
      expect(await whatIsLeftIn(box), run.output()).toEqual(nothing);
    });

    test("when the cluster does not start", async () => {
      const box = sandbox();
      const moreWorkersThanPostgresAcceptsConnectionsFor =
        "--maxWorkers=100000";
      const run = startRun(box, "pass", [
        moreWorkersThanPostgresAcceptsConnectionsFor,
      ]);
      await run.exited;
      expect(run.process.exitCode, run.output()).not.toBe(0);
      expect(await whatIsLeftIn(box), run.output()).toEqual(nothing);
    });

    test.for(["SIGTERM", "SIGINT"] as const)(
      "when the runner gets %s",
      async (signal) => {
        const box = sandbox();
        const run = await holdingRun(box);
        run.process.kill(signal);
        await run.exited;
        expect(await whatIsLeftIn(box), run.output()).toEqual(nothing);
      },
    );

    test("that a killed run left behind, when the next run starts", async () => {
      const box = sandbox();
      const killed = await holdingRun(box);
      killed.process.kill("SIGKILL");
      await killed.exited;
      expect(readdirSync(box.temp)).not.toEqual([]);
      const next = startRun(box, "pass");
      await next.exited;
      expect(next.process.exitCode, next.output()).toBe(0);
      expect(await whatIsLeftIn(box), next.output()).toEqual(nothing);
    });
  },
);
