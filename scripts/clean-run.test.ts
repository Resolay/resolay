import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";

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
    {
      env: { ...process.env, TMPDIR: temporary, RESOLAY_RUN_PLACES: "0" },
    },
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

const root = fileURLToPath(new URL("..", import.meta.url));
const memoryFolder = "/dev/shm";
const printsFolder = "console.log(os.tmpdir());";
const untilInputEnds = `${printsFolder} process.stdin.resume();`;

function machine() {
  const home = mkdtempSync(join(tmpdir(), "clean-run-home-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const { CI: _, TMPDIR: __, ...inherited } = process.env;
  const start = (args: string[], changes: NodeJS.ProcessEnv = {}) => {
    const run = spawn(process.execPath, args, {
      cwd: root,
      env: { ...inherited, HOME: home, RESOLAY_RUN_PLACES: "1", ...changes },
    });
    onTestFinished(() => void run.kill());
    run.stdin.on("error", () => {});
    let output = "";
    let errors = "";
    run.stdout.on("data", (chunk) => {
      output += chunk;
    });
    run.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    return {
      run,
      printed: once(run.stdout, "data").then(([chunk]) => String(chunk).trim()),
      complained: once(run.stderr, "data").then(([chunk]) => String(chunk)),
      closed: once(run, "close").then(([code]) => ({ code, output, errors })),
    };
  };
  return { home, folders: join(home, ".cache", "resolay"), start };
}

const cleaned = (code: string, cleaner = script) => [
  cleaner,
  process.execPath,
  "-e",
  code,
];

const temporaryFolders = [
  { set: "unset", TMPDIR: undefined },
  ...(existsSync(memoryFolder)
    ? [{ set: "in memory", TMPDIR: memoryFolder }]
    : []),
];

test.for(temporaryFolders)(
  "with TMPDIR $set a run writes to a folder on disk",
  async ({ TMPDIR }) => {
    const { folders, start } = machine();
    const { code, output } = await start(cleaned(printsFolder), { TMPDIR })
      .closed;
    expect(code).toBe(0);
    expect(dirname(output.trim())).toBe(folders);
    expect(existsSync(output.trim())).toBe(false);
  },
);

test.for(temporaryFolders)(
  "with TMPDIR $set a directly started vitest file keeps its database on disk",
  { timeout: 60_000 },
  async ({ TMPDIR }) => {
    const { folders, start } = machine();
    const vitest = join(root, "node_modules/vitest/vitest.mjs");
    const file = "test/run-folder.test.ts";
    const { code, output, errors } = await start(
      [vitest, "run", "--root", "apps/server", file],
      { TMPDIR, EXPECTED_RUN_FOLDERS: folders },
    ).closed;
    expect(code, output + errors).toBe(0);
    expect(readdirSync(folders)).toEqual([]);
  },
);

const direct = JSON.stringify(
  new URL("clean-run-direct.ts", import.meta.url).href,
);
const importsDirect = (then: string) => [
  "--input-type=module",
  "-e",
  `import { spawnSync } from "node:child_process"; await import(${direct}); console.log(process.pid, process.env.TMPDIR); ${then}`,
];

test("a directly started program runs in its own process, and its workers keep its folder", async () => {
  const { folders, start } = machine();
  const worker = JSON.stringify(importsDirect(""));
  const { run, closed } = start(
    importsDirect(
      `spawnSync(process.execPath, ${worker}, { stdio: "inherit" });`,
    ),
  );
  const { code, output } = await closed;
  const [first = "", second = ""] = output.trim().split("\n");
  const [pid, folder = ""] = first.split(" ");
  expect(code).toBe(0);
  expect(Number(pid)).toBe(run.pid);
  expect(dirname(folder)).toBe(folders);
  expect(second.split(" ")[1]).toBe(folder);
  expect(readdirSync(folders)).toEqual([]);
});

test("a signal ends a directly started program, and the next run removes its folder", async () => {
  const { folders, start } = machine();
  const { run, printed } = start(importsDirect(staysAlive));
  const [, folder = ""] = (await printed).split(" ");
  const ended = once(run, "exit");
  run.kill("SIGTERM");
  expect(await ended).toEqual([null, "SIGTERM"]);
  expect(existsSync(folder)).toBe(true);
  await start(importsDirect("")).closed;
  expect(readdirSync(folders)).toEqual([]);
});

const endedPid = 2 ** 31 - 1;

test("only folders in the cache are removed, and neither links nor files", async () => {
  const { home, folders, start } = machine();
  const name = `resolay-${endedPid}-abc123`;
  const chosen = join(home, "chosen");
  mkdirSync(join(chosen, name), { recursive: true });
  mkdirSync(folders, { recursive: true });
  symlinkSync(chosen, join(folders, `resolay-${endedPid}-linked`));
  writeFileSync(join(folders, `resolay-${endedPid}-afile1`), "");
  mkdirSync(join(folders, name));
  await start(cleaned(""), { TMPDIR: chosen }).closed;
  expect(readdirSync(chosen)).toEqual([name]);
  await start(cleaned("")).closed;
  expect(readdirSync(folders).sort()).toEqual([
    "place-0",
    `resolay-${endedPid}-afile1`,
    `resolay-${endedPid}-linked`,
  ]);
});

test("a TMPDIR on disk is respected", async () => {
  const { home, start } = machine();
  const { output } = await start(cleaned(printsFolder), { TMPDIR: home })
    .closed;
  expect(dirname(output.trim())).toBe(home);
});

test("the folder stays short enough for sockets in a checkout with a long path", async () => {
  const { home, folders, start } = machine();
  const checkout = join(home, "long".repeat(30));
  mkdirSync(checkout);
  const copy = join(checkout, "clean-run.ts");
  copyFileSync(script, copy);
  copyFileSync(
    join(root, "scripts/clean-run-direct.ts"),
    join(checkout, "clean-run-direct.ts"),
  );
  const { output } = await start(cleaned(printsFolder, copy)).closed;
  expect(dirname(output.trim())).toBe(folders);
  expect(output.trim().length - home.length).toBeLessThanOrEqual(40);
});

test("a second run waits until the first has ended", async () => {
  const { start } = machine();
  const first = start(cleaned(untilInputEnds));
  await first.printed;
  const second = start(cleaned(printsFolder));
  expect(await second.complained).toMatch(/waiting for one of 1 places/);
  first.run.stdin.end();
  await first.closed;
  expect(await second.closed).toMatchObject({
    code: 0,
    output: expect.stringMatching(/./),
    errors: expect.stringMatching(/^[^\n]+\n$/),
  });
});

const noLimit = { RESOLAY_RUN_PLACES: "0" };

test("a run killed with SIGKILL frees its place, and its folder goes once nothing uses it", async () => {
  const { start } = machine();
  const first = start(
    cleaned(
      `const member = child_process.spawn(process.execPath, ["-e", "${staysAlive}"], { stdio: "ignore" });
      console.log(process.pid + " " + member.pid + " " + os.tmpdir()); ${staysAlive}`,
    ),
  );
  const [leader, member, folder = ""] = (await first.printed).split(" ");
  const second = start(cleaned(untilInputEnds));
  await second.complained;
  first.run.kill("SIGKILL");
  await second.printed;
  process.kill(Number(leader), "SIGKILL");
  await first.closed;
  expect((await start(cleaned(""), noLimit).closed).code).toBe(0);
  expect(existsSync(folder)).toBe(true);
  process.kill(Number(member), "SIGKILL");
  await vi.waitUntil(() => !groupExists(Number(leader)));
  second.run.stdin.end();
  await second.closed;
  expect((await start(cleaned(printsFolder)).closed).code).toBe(0);
  expect(existsSync(folder)).toBe(false);
});

test("a run inside a run does not wait", async () => {
  const { start } = machine();
  const inner = JSON.stringify(cleaned(printsFolder));
  const nested = `child_process.spawnSync(process.execPath, ${inner}, { stdio: "inherit" });`;
  const { code, output, errors } = await start(cleaned(nested)).closed;
  expect({ code, errors }).toEqual({ code: 0, errors: "" });
  expect(output).toMatch(/./);
});

test.for([{ CI: "true" }, { RESOLAY_RUN_PLACES: "0" }])(
  "%o does not wait",
  async (environment) => {
    const { start } = machine();
    const first = start(cleaned(untilInputEnds));
    await first.printed;
    const second = start(cleaned(printsFolder), environment);
    expect(await second.closed).toMatchObject({ code: 0, errors: "" });
  },
);

test("a run that may finish is told of every signal and is not killed", async () => {
  const { start } = machine();
  const [cleaner = "", ...command] = cleaned(
    `let told = 0; process.on("SIGINT", () => { told += 1; console.log("told"); if (told === 2) process.exit(); }); ${untilInputEnds}`,
  );
  const { run, printed, closed } = start([cleaner, "--let-finish", ...command]);
  await printed;
  for (const _ of [1, 2]) {
    const heard = once(run.stdout, "data");
    run.kill("SIGINT");
    await heard;
  }
  expect(await closed).toMatchObject({
    code: 130,
    output: expect.stringMatching(/\ntold\ntold\n$/),
  });
});

test.for(["-1", "0.5", "bogus"])(
  "RESOLAY_RUN_PLACES=%s stops with one line",
  async (RESOLAY_RUN_PLACES) => {
    const { start } = machine();
    const run = start(cleaned(printsFolder), { RESOLAY_RUN_PLACES });
    expect(await run.closed).toEqual({
      code: 2,
      output: "",
      errors: expect.stringMatching(/^clean-run: RESOLAY_RUN_PLACES [^\n]+\n$/),
    });
  },
);

test("an empty RESOLAY_RUN_PLACES counts as not set", async () => {
  const { folders, start } = machine();
  const run = start(cleaned(""), { RESOLAY_RUN_PLACES: "" });
  expect((await run.closed).code).toBe(0);
  expect(readdirSync(folders).join()).toMatch(/^place-\d$/);
});

test("a run goes on when its marker cannot be written", async () => {
  const { home, start } = machine();
  const preload = join(home, "full.cjs");
  writeFileSync(
    preload,
    `const fs = require("node:fs");
const full = (path) => /runner/.test(path) && Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
const { writeFile, writeFileSync } = fs;
fs.writeFile = (path, data, done) => full(path) ? done(full(path)) : writeFile(path, data, done);
fs.writeFileSync = (path, data) => { if (full(path)) throw full(path); writeFileSync(path, data); };
require("node:module").syncBuiltinESMExports();`,
  );
  const run = start(["--require", preload, ...cleaned(printsFolder)]);
  expect(await run.closed).toMatchObject({ code: 0, errors: "" });
});

test("pnpm build passes its arguments to the web build and returns its exit code", async () => {
  const { home, start } = machine();
  for (const [name, body] of [
    ["tsc", ""],
    ["pnpm", 'echo "$*"; exit 7'],
  ] as const)
    writeFileSync(join(home, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const { scripts } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const shell = `child_process.spawnSync("sh", ["-c", process.argv[1] + ' --mode "a b"'], { stdio: "inherit" }).status`;
  const run = start(["-e", `process.exit(${shell})`, scripts.build], {
    PATH: `${home}:${process.env.PATH}`,
  });
  expect(await run.closed).toMatchObject({
    code: 7,
    output: "--filter @resolay/web build --mode a b\n",
  });
});
