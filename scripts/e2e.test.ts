import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";

const script = fileURLToPath(new URL("e2e.sh", import.meta.url));

const untilKilled = `echo ready; until [ -e "$STATE/killed" ]; do sleep 0.1; done; exit 137`;

type Docker = { build?: string; run?: string; rm?: string };

async function runWith(
  { build = "", run = "", rm = `rm -f "$STATE/container"` }: Docker,
  signal?: NodeJS.Signals,
) {
  const root = mkdtempSync(join(tmpdir(), "e2e-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  for (const folder of ["scripts", "bin", "state"])
    mkdirSync(join(root, folder));
  copyFileSync(script, join(root, "scripts/e2e.sh"));
  writeFileSync(
    join(root, "bin/docker"),
    `#!/usr/bin/env bash
case $1 in
  build) touch "$STATE/image"; ${build} ;;
  run) touch "$STATE/container"; ${run} ;;
  container) [ -e "$STATE/container" ] ;;
  kill) touch "$STATE/killed" ;;
  cp) [ ! -e "$STATE/failed" ] || touch "$3/trace.zip" ;;
  rm) ${rm} ;;
  image) rm -f "$STATE/image" ;;
esac
`,
    { mode: 0o755 },
  );
  const child = spawn("bash", [join(root, "scripts/e2e.sh")], {
    env: {
      ...process.env,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      STATE: state,
    },
  });
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  if (signal !== undefined) {
    await once(child.stdout, "data");
    child.kill(signal);
  } else child.stdout.resume();
  const [exitCode] = await once(child, "close");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" });
  return {
    exitCode,
    errors,
    left: ["container", "image"].filter((name) =>
      files.includes(`state/${name}`),
    ),
    results: files.filter((file) => /^test-results\/.+\//.test(file)).length,
    folder: files.includes("test-results"),
  };
}

const nothingLeft = { left: [], results: 0, folder: false };

test("a passing run exits with 0 and leaves no container, image or file", async () => {
  expect(await runWith({})).toMatchObject({ exitCode: 0, ...nothingLeft });
});

test("a failing run keeps the exit code of the tests and the files they left", async () => {
  expect(
    await runWith({ run: `touch "$STATE/failed"; exit 124` }),
  ).toMatchObject({ exitCode: 124, left: [], results: 1 });
});

test("a failing build starts no container and leaves nothing", async () => {
  expect(await runWith({ build: "exit 7" })).toMatchObject({
    exitCode: 7,
    ...nothingLeft,
  });
});

test("a passing run whose container cannot be removed fails and names it", async () => {
  const run = await runWith({ rm: "exit 1" });
  expect(run).toMatchObject({ exitCode: 1, left: ["container"] });
  expect(run.errors).toMatch(/could not remove its container resolay-e2e-\d/);
});

test.for([
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)(
  "%s ends the build or the tests, and the run leaves nothing",
  async ([signal, exitCode]) => {
    for (const docker of [
      { build: "echo ready; sleep 20" },
      { run: untilKilled },
    ]) {
      expect(await runWith(docker, signal)).toMatchObject({
        exitCode,
        ...nothingLeft,
      });
    }
  },
);
