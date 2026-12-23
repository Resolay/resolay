import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { endedRun, endings } from "./ended-run.ts";
import { ownInTest, testDirectory } from "./temporary-directory.ts";

const vitest = fileURLToPath(
  new URL("../../../node_modules/vitest/vitest.mjs", import.meta.url),
);

function runThat(caseName: string, options: object) {
  return endedRun(
    ownInTest,
    testDirectory("teardown-"),
    [
      vitest,
      "run",
      "--config",
      "test/teardown/vitest.config.ts",
      "-t",
      caseName,
    ],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), ...options },
  );
}

test.each<(typeof endings)[number]>([
  ...endings,
  { ending: "loses Postgres", caseName: "loses Postgres", succeeds: true },
])(
  "a run that $ending leaves no process and no file",
  { timeout: 60_000 },
  async ({ caseName, succeeds = false, shows = [], ...options }) => {
    const run = await runThat(caseName, options);
    expect(run).toMatchObject({ left: [], processesLeft: false });
    expect(run.exitCode === 0).toBe(succeeds);
    for (const line of shows) expect(run.output).toContain(line);
  },
);
