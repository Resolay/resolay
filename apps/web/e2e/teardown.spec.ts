import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { endedRun, endings } from "../../server/test/ended-run.ts";
import { temporaryDirectory } from "../../server/test/owned.ts";
import { runDirectory } from "./instance.ts";
import { claimPort } from "./start-instance.ts";
import { expect, test } from "./test.ts";

const playwright = fileURLToPath(
  new URL("../../../node_modules/@playwright/test/cli.js", import.meta.url),
);

for (const {
  ending,
  caseName,
  succeeds = false,
  shows = [],
  ...options
} of endings) {
  test(`a run that ${ending} leaves no process and no file`, async ({
    own,
  }) => {
    test.setTimeout(60_000);
    const scratch = temporaryDirectory(own, runDirectory(), "teardown-");
    const run = await endedRun(
      own,
      scratch,
      [playwright, "test", "--config", "e2e/teardown", "-g", caseName],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        ...options,
        env: {
          ...options.env,
          RESOLAY_E2E_PORT: String(await claimPort(0)),
          PWTEST_CACHE_DIR: join(scratch, "cache"),
        },
      },
    );
    expect(run).toMatchObject({ left: [], processesLeft: false });
    expect(run.exitCode === 0).toBe(succeeds);
    for (const line of shows) expect(run.output).toContain(line);
  });
}
