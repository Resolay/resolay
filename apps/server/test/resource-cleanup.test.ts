import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  createSandbox,
  nothing,
  type Run,
  reachesItsTests,
  runningProcesses,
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
const exitCodeAfter = { SIGINT: 130, SIGTERM: 143 };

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

function postmastersOf(box: Sandbox) {
  return runningProcesses(box).filter(
    ({ command }) =>
      command[0]?.endsWith("/postgres") && command.includes("-D"),
  );
}

async function holdingRun(box: Sandbox): Promise<Run> {
  const run = startRun(box, "hold");
  expect(await reachesItsTests(box, run, runTimeoutMs), run.output()).toBe(
    true,
  );
  expect(postmastersOf(box)).toHaveLength(1);
  return run;
}

describe.skipIf(process.platform !== "linux")(
  "a server test run releases its cluster",
  { timeout: runTimeoutMs },
  () => {
    test("when a test fails, and keeps every temporary file in one directory until then", async () => {
      const box = createSandbox(onTestFinished);
      const run = startRun(box, "fail");
      const itsOwnDirectoryAndNothingElse = 1;
      expect(await temporaryNamesDuring(box, run)).toHaveLength(
        itsOwnDirectoryAndNothingElse,
      );
      expect(await run.ended, run.output()).toEqual({
        exitCode: 1,
        signal: null,
      });
      expect(existsSync(box.startedMarker)).toBe(true);
      expect(run.output()).toContain("the scenario fails its test");
      expect(await whatIsLeftIn(box), run.output()).toEqual(nothing);
    });

    test("when the cluster does not start", async () => {
      const box = createSandbox(onTestFinished);
      const moreWorkersThanPostgresAcceptsConnectionsFor =
        "--maxWorkers=100000";
      const run = startRun(box, "pass", [
        moreWorkersThanPostgresAcceptsConnectionsFor,
      ]);
      expect(await run.ended, run.output()).toEqual({
        exitCode: 1,
        signal: null,
      });
      expect(existsSync(box.startedMarker)).toBe(false);
      expect(run.output()).toContain("The test cluster did not start");
      expect(run.output()).toContain("max_connections");
      expect(await whatIsLeftIn(box), run.output()).toEqual(nothing);
    });

    test.for(["SIGTERM", "SIGINT"] as const)(
      "when the runner gets %s",
      async (signal) => {
        const box = createSandbox(onTestFinished);
        const run = await holdingRun(box);
        expect(run.process.kill(signal)).toBe(true);
        expect(await run.ended, run.output()).toEqual({
          exitCode: exitCodeAfter[signal],
          signal: null,
        });
        expect(await whatIsLeftIn(box), run.output()).toEqual(nothing);
      },
    );

    test("that a killed run left behind, when the next run starts", async () => {
      const box = createSandbox(onTestFinished);
      const killed = await holdingRun(box);
      expect(killed.process.kill("SIGKILL")).toBe(true);
      expect(await killed.ended).toEqual({ exitCode: null, signal: "SIGKILL" });
      expect(postmastersOf(box)).toHaveLength(1);
      expect(readdirSync(box.temp)).toHaveLength(1);
      const next = startRun(box, "pass");
      expect(await next.ended, next.output()).toEqual({
        exitCode: 0,
        signal: null,
      });
      expect(next.output()).toContain("removed 1, left 0 in place");
      expect(await whatIsLeftIn(box), next.output()).toEqual(nothing);
    });
  },
);
