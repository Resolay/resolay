import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import {
  createSandbox,
  killRunnerAndChildren,
  nothing,
  type Run,
  type RunningProcess,
  reachesItsTests,
  runningProcesses,
  type Sandbox,
  startRunner,
  whatIsLeftIn,
} from "../../server/test/cleanup-sandbox.ts";
import { claimPort } from "./start-instance.ts";

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const playwrightEntry = join(
  dirname(
    createRequire(import.meta.url).resolve("@playwright/test/package.json"),
  ),
  "cli.js",
);
const runTimeoutMs = 120_000;
const exitCodeAfter = { SIGINT: 130, SIGTERM: 143 };
const theInstanceOfTheRunAndTheInstanceOfTheTest = 2;

type Scenario = "pass" | "fail" | "hold";

test.skip(process.platform !== "linux");
test.describe.configure({ timeout: runTimeoutMs });

const removals: (() => Promise<void>)[] = [];

function sandbox(): Sandbox {
  return createSandbox((remove) => removals.push(remove));
}

test.afterEach(async () => {
  const outcomes = await Promise.allSettled(
    removals.splice(0).map((remove) => remove()),
  );
  const failures = outcomes.flatMap((outcome) =>
    outcome.status === "rejected" ? [outcome.reason] : [],
  );
  if (failures.length > 0) {
    throw new AggregateError(failures, "a sandbox was not removed");
  }
});

function startRun(box: Sandbox, scenario: Scenario, port: number): Run {
  return startRunner(
    box,
    scenario,
    [
      playwrightEntry,
      "test",
      "--config",
      "e2e/cleanup-run/playwright.config.ts",
      "--output",
      join(box.root, "playwright-output"),
    ],
    {
      cwd: webRoot,
      env: {
        RESOLAY_E2E_PORT: String(port),
        PWTEST_CACHE_DIR: join(box.root, "playwright-cache"),
      },
    },
  );
}

function postmastersOf(box: Sandbox) {
  return runningProcesses(box).filter(isPostmaster);
}

function isPostmaster({ command }: RunningProcess) {
  return command[0]?.endsWith("/postgres") && command.includes("-D");
}

function isServer({ command }: RunningProcess) {
  return command.at(-1) === "serve";
}

function serversOf(box: Sandbox) {
  return runningProcesses(box).filter(isServer);
}

async function holdingRun(box: Sandbox, port: number): Promise<Run> {
  const run = startRun(box, "hold", port);
  expect(await reachesItsTests(box, run, runTimeoutMs), run.output()).toBe(
    true,
  );
  expect(postmastersOf(box)).toHaveLength(
    theInstanceOfTheRunAndTheInstanceOfTheTest,
  );
  expect(serversOf(box)).toHaveLength(
    theInstanceOfTheRunAndTheInstanceOfTheTest,
  );
  return run;
}

test("an end-to-end run releases its instance when its tests fail", async () => {
  const box = sandbox();
  const run = startRun(box, "fail", await claimPort(0));
  expect(await run.ended, run.output()).toEqual({ exitCode: 1, signal: null });
  expect(existsSync(box.startedMarker)).toBe(true);
  expect(run.output()).toContain("the scenario fails its test");
  expect(await whatIsLeftIn(box), run.output()).toEqual(nothing);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`an end-to-end run releases the instance of the run and the instance of a test when the runner gets ${signal}`, async () => {
    const box = sandbox();
    const run = await holdingRun(box, await claimPort(0));
    expect(run.process.kill(signal)).toBe(true);
    expect(await run.ended, run.output()).toEqual({
      exitCode: exitCodeAfter[signal],
      signal: null,
    });
    expect(await whatIsLeftIn(box), run.output()).toEqual(nothing);
  });
}

test("the next end-to-end run on the same port reclaims what a killed run left behind", async () => {
  const box = sandbox();
  const port = await claimPort(0);
  const killed = await holdingRun(box, port);
  const itsWorkers = (child: RunningProcess) =>
    !isPostmaster(child) && !isServer(child);
  expect(killRunnerAndChildren(box, killed, itsWorkers)).toEqual([
    "sent",
    "sent",
  ]);
  expect(await killed.ended).toEqual({ exitCode: null, signal: "SIGKILL" });
  expect(postmastersOf(box)).toHaveLength(
    theInstanceOfTheRunAndTheInstanceOfTheTest,
  );
  expect(readdirSync(box.temp)).toHaveLength(
    theInstanceOfTheRunAndTheInstanceOfTheTest,
  );
  const next = startRun(box, "pass", port);
  expect(await next.ended, next.output()).toEqual({
    exitCode: 0,
    signal: null,
  });
  expect(next.output()).toContain("removed 2, left 0 in place");
  expect(await whatIsLeftIn(box), next.output()).toEqual(nothing);
});
