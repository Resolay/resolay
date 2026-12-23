import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";

vi.setConfig({ testTimeout: 15_000 });

const script = fileURLToPath(new URL("clean-run.ts", import.meta.url));
const childFor = (ms: number) =>
  `child_process.spawn(process.execPath, ["-e", "setTimeout(() => {}, ${ms})"], { stdio: "ignore" }).unref();`;
const staysAlive = "setTimeout(() => {}, 20_000);";
const ignoresSigint = `${staysAlive} ${childFor(20_000)} process.on("SIGINT", () => {});`;

function groupExists(leader: number): boolean {
  try {
    return process.kill(-leader, 0);
  } catch {
    return false;
  }
}

async function cleanRun(standIn: string, signals: NodeJS.Signals[]) {
  const temporary = mkdtempSync(join(tmpdir(), "clean-run-"));
  const code = `fs.writeFileSync(os.tmpdir() + "/file", ""); ${standIn} console.log(process.pid);`;
  const cleaner = spawn(
    process.execPath,
    [script, process.execPath, "-e", code],
    { env: { ...process.env, TMPDIR: temporary } },
  );
  let output = "";
  cleaner.stderr.on("data", (chunk) => {
    output += chunk;
  });
  cleaner.stdout.on("data", (chunk) => {
    output += chunk;
  });
  const closed = once(cleaner, "close");
  await once(cleaner.stdout, "data");
  const started = performance.now();
  for (const signal of signals) {
    cleaner.kill(signal);
    await delay(200);
  }
  const [exitCode] = await closed;
  const seconds = (performance.now() - started) / 1000;
  const groupLeft = groupExists(Number.parseInt(output, 10));
  const filesLeft = readdirSync(temporary);
  rmSync(temporary, { recursive: true, force: true });
  return { exitCode, output, seconds, groupLeft, filesLeft };
}

type Case = {
  run: string;
  standIn: string;
  signals?: NodeJS.Signals[];
  exitCode: number;
  output?: RegExp;
  withinSeconds?: number;
};

test.concurrent.for<Case>([
  {
    run: "a passing run whose last process ends a moment later passes",
    standIn: childFor(500),
    exitCode: 0,
    output: /^\d+\n$/,
  },
  {
    run: "a failing run that leaves a live process keeps its exit code",
    standIn: `${childFor(20_000)} process.exitCode = 3;`,
    exitCode: 3,
  },
  {
    run: "a passing run that leaves a live process fails and says so",
    standIn: childFor(20_000),
    exitCode: 1,
    output: /the run left a live process/,
  },
  ...(["SIGHUP", "SIGINT", "SIGTERM"] as const).map((signal, index) => ({
    run: `${signal} reaches the runner`,
    standIn: `${staysAlive} process.on("${signal}", () => { console.log("told"); process.exit(0); });`,
    signals: [signal],
    exitCode: [129, 130, 143][index] ?? 0,
    output: /told/,
  })),
  {
    run: "a runner that ignores a signal is killed after a fixed time",
    standIn: ignoresSigint,
    signals: ["SIGINT"],
    exitCode: 130,
  },
  {
    run: "a second signal kills a runner that ignored the first at once",
    standIn: ignoresSigint,
    signals: ["SIGINT", "SIGINT"],
    exitCode: 130,
    withinSeconds: 3,
  },
  {
    run: "a killed runner fails the run and its other processes end",
    standIn: `${childFor(20_000)} setImmediate(() => process.kill(process.pid, "SIGKILL"));`,
    exitCode: 137,
  },
])(
  "$run",
  async ({
    standIn,
    signals = [],
    exitCode,
    output = /./,
    withinSeconds = 15,
  }) => {
    const run = await cleanRun(standIn, signals);
    expect(run).toMatchObject({ exitCode, groupLeft: false, filesLeft: [] });
    expect(run.output).toMatch(output);
    expect(run.seconds).toBeLessThan(withinSeconds);
  },
);
