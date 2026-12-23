import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import {
  createSandbox,
  nothing,
  type Run,
  reachesItsTests,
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

type Scenario = "pass" | "fail" | "hold";

test.skip(process.platform !== "linux");
test.describe.configure({ timeout: runTimeoutMs });

const sandboxes: Sandbox[] = [];

function sandbox(): Sandbox {
  const box = createSandbox();
  sandboxes.push(box);
  return box;
}

test.afterEach(async () => {
  await Promise.all(sandboxes.splice(0).map((box) => box.remove()));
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
    ],
    {
      cwd: webRoot,
      env: {
        RESOLAY_E2E_PORT: String(port),
        PWTEST_CACHE_DIR: join(box.temp, "..", "playwright-cache"),
      },
    },
  );
}

async function holdingRun(box: Sandbox, port: number): Promise<Run> {
  const run = startRun(box, "hold", port);
  expect(await reachesItsTests(box, run, runTimeoutMs), run.output()).toBe(
    true,
  );
  return run;
}

test("an end-to-end run releases its instance when its tests fail", async () => {
  const box = sandbox();
  const run = startRun(box, "fail", await claimPort(0));
  await run.exited;
  expect(run.process.exitCode, run.output()).toBe(1);
  expect(await whatIsLeftIn(box), run.output()).toEqual(nothing);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`an end-to-end run releases the instance of the run and the instance of a test when the runner gets ${signal}`, async () => {
    const box = sandbox();
    const run = await holdingRun(box, await claimPort(0));
    run.process.kill(signal);
    await run.exited;
    expect(await whatIsLeftIn(box), run.output()).toEqual(nothing);
  });
}

test("the next end-to-end run on the same port reclaims what a killed run left behind", async () => {
  const box = sandbox();
  const port = await claimPort(0);
  const killed = await holdingRun(box, port);
  killed.process.kill("SIGKILL");
  await killed.exited;
  expect(readdirSync(box.temp)).not.toEqual([]);
  const next = startRun(box, "pass", port);
  await next.exited;
  expect(next.process.exitCode, next.output()).toBe(0);
  expect(await whatIsLeftIn(box), next.output()).toEqual(nothing);
});
