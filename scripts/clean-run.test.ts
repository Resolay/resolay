import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";

vi.setConfig({ testTimeout: 15_000 });

const script = fileURLToPath(new URL("clean-run.ts", import.meta.url));
const childFor = (ms: number) =>
  `child_process.spawn(process.execPath, ["-e", "setTimeout(() => {}, ${ms})"], { stdio: "ignore" }).unref();`;
const staysAlive = "setTimeout(() => {}, 20_000);";
const ignoresSigint = `${staysAlive} process.on("SIGINT", () => { console.log("ignored"); setTimeout(() => console.log("outlived"), 3000); }); started();`;
const endsWithItsChildOn = (signal: NodeJS.Signals) => `
  const child = child_process.spawn(process.execPath, ["-e", "${staysAlive} process.on('${signal}', () => process.exit(7)); process.send('ready');"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const told = Promise.all([events.once(child, "exit"), events.once(process, "${signal}")]);
  told.then(([[code]]) => { console.log("child exit " + code); process.exit(0); });
  child.once("message", started);`;

function groupExists(leader: number): boolean {
  try {
    return process.kill(-leader, 0);
  } catch {
    return false;
  }
}

async function cleanRun(standIn: string, signals: NodeJS.Signals[]) {
  const temporary = mkdtempSync(join(tmpdir(), "clean-run-"));
  const code = `const started = () => console.log(process.pid); fs.writeFileSync(os.tmpdir() + "/file", ""); ${standIn}`;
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
  const started = performance.now();
  for (const signal of signals) {
    await once(cleaner.stdout, "data");
    cleaner.kill(signal);
  }
  const [exitCode] = await closed;
  const seconds = (performance.now() - started) / 1000;
  const groupLeft = groupExists(Number(output.match(/^\d+$/m)?.[0]));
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
  atLeastSeconds?: number;
};

test.concurrent.for<Case>([
  {
    run: "a passing run whose last process ends a moment later passes",
    standIn: `${childFor(500)} started();`,
    exitCode: 0,
    output: /^\d+\n$/,
  },
  {
    run: "a failing run that leaves a live process keeps its exit code",
    standIn: `${childFor(20_000)} process.exitCode = 3; started();`,
    exitCode: 3,
  },
  {
    run: "a passing run that leaves a live process fails and says so",
    standIn: `${childFor(20_000)} started();`,
    exitCode: 1,
    output: /the run left a live process/,
  },
  ...(["SIGHUP", "SIGINT", "SIGTERM"] as const).map((signal, index) => ({
    run: `${signal} reaches the runner and its child`,
    standIn: endsWithItsChildOn(signal),
    signals: [signal],
    exitCode: [129, 130, 143][index] ?? 0,
    output: /child exit 7/,
  })),
  {
    run: "a runner that ignores a signal is killed after a fixed time",
    standIn: ignoresSigint,
    signals: ["SIGINT"],
    exitCode: 130,
    atLeastSeconds: 3,
  },
  {
    run: "a second signal kills a runner that ignored the first at once",
    standIn: ignoresSigint,
    signals: ["SIGINT", "SIGINT"],
    exitCode: 130,
    output: /^\d+\nignored\n$/,
  },
  {
    run: "a killed runner fails the run and its other processes end",
    standIn: `${childFor(20_000)} started(); process.kill(process.pid, "SIGKILL");`,
    exitCode: 137,
  },
])(
  "$run",
  async ({
    standIn,
    signals = [],
    exitCode,
    output = /./,
    atLeastSeconds = 0,
  }) => {
    const run = await cleanRun(standIn, signals);
    expect(run).toMatchObject({ exitCode, groupLeft: false, filesLeft: [] });
    expect(run.output).toMatch(output);
    expect(run.seconds).toBeGreaterThanOrEqual(atLeastSeconds);
  },
);
