import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";
import { previousReleaseTag } from "./api-check.ts";
import {
  type Change,
  type ChangeKind,
  type CheckId,
  type Cost,
  checkOrder,
  checks,
  globPattern,
  isCrossCutting,
  type Plan,
  plan,
  planForMerged,
  planForUnknownChange,
  readFormalPaths,
  vitestOptions,
} from "./preflight-rules.ts";

const repository = fileURLToPath(new URL("..", import.meta.url));

const usage = `Usage: pnpm preflight [options] [path ...]

Runs the fast CI checks that a change needs and names the others.
The change is every path changed since the merge base with origin/main:
commits, staged, unstaged, and untracked files. Without origin/main the
change is unknown and every check is selected; name another base with
--base. Paths given on the command line replace the change.

Options:
  --plan          print the plan and run nothing
  --merged        only run pnpm typecheck on HEAD with the last fetched
                  origin/main merged into it, in a temporary folder
  --heavy         also run the heavy checks
  --only a,b      run only these checks, heavy ones included
  --skip a,b      do not run these checks
  --base <ref>    compare with <ref> instead of origin/main
  --fail-fast     stop after the first failed check
  --verbose       stream the output of every check
  --json          print one JSON object instead of the table
  --help          print this help

Checks: ${checkOrder.join(", ")}

Exit codes: 0 every selected check ran and passed, 1 a check failed,
2 usage error, 3 nothing failed but a selected check did not run.
`;

export type Options = {
  help: boolean;
  planOnly: boolean;
  merged: boolean;
  paths: string[];
  base: string | undefined;
  heavy: boolean;
  only: CheckId[] | undefined;
  skip: CheckId[];
  failFast: boolean;
  verbose: boolean;
  json: boolean;
};

type Switch = Exclude<keyof Options, "paths" | "base" | "only" | "skip">;

const switches = new Map<string, Switch>([
  ["--help", "help"],
  ["-h", "help"],
  ["--plan", "planOnly"],
  ["--merged", "merged"],
  ["--heavy", "heavy"],
  ["--fail-fast", "failFast"],
  ["--verbose", "verbose"],
  ["--json", "json"],
]);

function isCheckId(id: string): id is CheckId {
  return (checkOrder as readonly string[]).includes(id);
}

export function parseArguments(
  argv: readonly string[],
): Options | { error: string } {
  const options: Options = {
    help: false,
    planOnly: false,
    merged: false,
    paths: [],
    base: undefined,
    heavy: false,
    only: undefined,
    skip: [],
    failFast: false,
    verbose: false,
    json: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] ?? "";
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const switchName = switches.get(argument);
    if (switchName !== undefined) {
      options[switchName] = true;
    } else if (flag === "--base" || flag === "--only" || flag === "--skip") {
      const value = equals < 0 ? argv[++index] : argument.slice(equals + 1);
      if (value === undefined || value === "" || value.startsWith("-")) {
        return { error: `${flag} needs a value.` };
      }
      if (flag === "--base") {
        options.base = value;
        continue;
      }
      const ids = value.split(",").filter((id) => id !== "");
      const unknown = ids.filter((id) => !isCheckId(id));
      if (unknown.length > 0) {
        return {
          error: `Unknown check ${unknown.join(", ")}. The checks are ${checkOrder.join(", ")}.`,
        };
      }
      const named = ids.filter(isCheckId);
      if (flag === "--only") options.only = [...(options.only ?? []), ...named];
      else options.skip.push(...named);
    } else if (argument === "--") {
      options.paths.push(...argv.slice(index + 1));
      break;
    } else if (argument.startsWith("-")) {
      return { error: `Unknown option ${argument}.` };
    } else {
      options.paths.push(argument);
    }
  }
  if (options.base !== undefined && options.paths.length > 0) {
    return {
      error: "--base picks the commits to compare with, so it takes no paths.",
    };
  }
  if (options.merged && (options.base ?? options.paths[0]) !== undefined) {
    return { error: "--merged takes no --base and no paths." };
  }
  return options;
}

export type ChangeSet =
  | { source: "arguments"; changes: Change[] }
  | { source: "git"; base: string; behind: number; changes: Change[] }
  | { source: "merged" }
  | { source: "unknown"; reason: string };

export function parseNameStatus(output: string): Change[] {
  const fields = output.split("\0").filter((field) => field !== "");
  const changes: Change[] = [];
  for (
    let status = fields.shift();
    status !== undefined;
    status = fields.shift()
  ) {
    const path = fields.shift() ?? "";
    const letter = status[0];
    if (letter === "R") {
      changes.push(
        { path, kind: "renamed" },
        { path: fields.shift() ?? "", kind: "renamed" },
      );
    } else if (letter === "C") {
      changes.push({ path: fields.shift() ?? "", kind: "added" });
    } else {
      const kind =
        letter === "A" ? "added" : letter === "D" ? "deleted" : "modified";
      changes.push({ path, kind });
    }
  }
  return changes;
}

const conservativeness: Record<ChangeKind, number> = {
  modified: 0,
  added: 1,
  renamed: 2,
  deleted: 3,
};

export function mergeChanges(changes: readonly Change[]): Change[] {
  const merged = new Map<string, ChangeKind>();
  for (const { path, kind } of changes) {
    const held = merged.get(path);
    if (held === undefined || conservativeness[kind] > conservativeness[held]) {
      merged.set(path, kind);
    }
  }
  return [...merged]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, kind]) => ({ path, kind }));
}

function gitIn(root: string, env: NodeJS.ProcessEnv) {
  return (...args: string[]) =>
    spawnSync("git", args, {
      cwd: root,
      env,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
}

function gitOutputIn(root: string, env: NodeJS.ProcessEnv) {
  const git = gitIn(root, env);
  return (...args: string[]) => {
    const result = git(...args);
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
    }
    return result.stdout;
  };
}

const mainRef = "refs/remotes/origin/main";

export function collectChangeSet(
  root: string,
  base: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ChangeSet {
  const git = gitIn(root, env);
  const ref = base ?? mainRef;
  const name = base ?? "origin/main";
  if (git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`).status !== 0) {
    return {
      source: "unknown",
      reason: `no commit to compare with, ${name} did not resolve${base === undefined ? "; run git fetch origin main or pass --base <ref>" : ""}`,
    };
  }
  const committed = git("diff", "--name-status", "-M", "-z", `${ref}...HEAD`);
  if (committed.status !== 0) {
    return {
      source: "unknown",
      reason: `git diff ${name}...HEAD failed: ${committed.stderr.trim()}`,
    };
  }
  const output = gitOutputIn(root, env);
  const untracked = output("ls-files", "--others", "--exclude-standard", "-z")
    .split("\0")
    .filter((path) => path !== "")
    .map((path): Change => ({ path, kind: "added" }));
  return {
    source: "git",
    base: name,
    behind: Number(output("rev-list", "--count", `HEAD..${ref}`).trim()),
    changes: mergeChanges([
      ...parseNameStatus(committed.stdout),
      ...parseNameStatus(
        output("diff", "--cached", "--name-status", "-M", "-z"),
      ),
      ...parseNameStatus(output("diff", "--name-status", "-M", "-z")),
      ...untracked,
    ]),
  };
}

const vitest = (...args: string[]) => [
  "pnpm",
  "exec",
  "vitest",
  ...args,
  ...vitestOptions,
];

function testCommands(
  selection: Plan,
  exists: (path: string) => boolean,
): string[][] {
  const { projects, related, serverTests } = selection.tests;
  const relatedOnDisk = related.filter(exists);
  const serverTestsOnDisk = (serverTests ?? []).filter(exists);
  const excludedProjects = [
    ...projects,
    ...(serverTestsOnDisk.length > 0 ? ["@resolay/server"] : []),
  ];
  const commands = [
    ...(projects.length === 0
      ? []
      : [vitest("run", ...projects.map((project) => `--project=${project}`))]),
    ...(serverTestsOnDisk.length === 0
      ? []
      : [vitest("run", "--project=@resolay/server", ...serverTestsOnDisk)]),
    ...(relatedOnDisk.length === 0
      ? []
      : [
          [
            ...vitest("related", "--run", "--passWithNoTests"),
            ...excludedProjects.map((project) => `--project=!${project}`),
            ...relatedOnDisk,
          ],
        ]),
  ];
  return selection.everything.length > 0 || commands.length === 0
    ? checks.tests.local
    : commands;
}

function playwrightFileFilter(spec: string): string {
  return `(^|/)${spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

export function commandsFor(
  id: CheckId,
  selection: Plan,
  exists: (path: string) => boolean,
): string[][] {
  if (id === "tests") return testCommands(selection, exists);
  const specs = id === "e2e" ? (selection.e2eSpecs ?? []) : [];
  return checks[id].local.map((argv) => [
    ...argv,
    ...specs.map(playwrightFileFilter),
  ]);
}

export type Status =
  | "passed"
  | "failed"
  | "not run: heavy"
  | "not run: CI only"
  | "not run: skipped"
  | "not run: unavailable";

export type Result = {
  id: CheckId;
  cost: Cost;
  why: string[];
  status: Status;
  durationMs: number;
  reason?: string;
};

export type CheckRun = {
  outcome: "passed" | "failed" | "unavailable";
  output: string;
  reason?: string;
};

const statusOf: Record<CheckRun["outcome"], Status> = {
  passed: "passed",
  failed: "failed",
  unavailable: "not run: unavailable",
};

export type RunCheck = (id: CheckId) => Promise<CheckRun>;

type RunOptions = Pick<
  Options,
  "heavy" | "only" | "skip" | "failFast" | "verbose"
>;

function reasonNotToRun(
  id: CheckId,
  options: RunOptions,
  results: readonly Result[],
): { status: Status; reason: string } | undefined {
  const { cost, needs } = checks[id];
  if (cost === "ci-only") {
    return { status: "not run: CI only", reason: "CI runs it" };
  }
  if (options.skip.includes(id)) {
    return { status: "not run: skipped", reason: "skipped with --skip" };
  }
  const named =
    options.only === undefined ||
    options.only.some(
      (only) => only === id || checks[only].needs?.check === id,
    );
  if (!named) {
    return { status: "not run: skipped", reason: "not named in --only" };
  }
  if (cost === "heavy" && options.only === undefined && !options.heavy) {
    return { status: "not run: heavy", reason: "run it with --heavy" };
  }
  if (options.failFast && results.some(({ status }) => status === "failed")) {
    return { status: "not run: skipped", reason: "stopped after a failure" };
  }
  if (needs === undefined) return undefined;
  const needed = results.find((result) => result.id === needs.check);
  if (needed?.status !== "passed") {
    return {
      status: "not run: unavailable",
      reason: `needs ${needs.check} to pass first, because ${needs.because}, and ${needs.check} ${needed?.status === "failed" ? "failed" : `did not run${needed?.reason === undefined ? "" : ` (${needed.reason})`}`}`,
    };
  }
  return undefined;
}

function shortList(items: readonly string[], shown: number): string {
  return items.length <= shown
    ? items.join(", ")
    : `${items.slice(0, shown).join(", ")} +${items.length - shown} more`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function duration(milliseconds: number): string {
  if (milliseconds < 60_000) return `${(milliseconds / 1000).toFixed(1)}s`;
  const seconds = Math.round(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export async function runChecks(
  selection: Plan,
  options: RunOptions,
  runCheck: RunCheck,
  print: (text: string) => void,
): Promise<Result[]> {
  const results: Result[] = [];
  for (const [id, why] of selection.checks) {
    const { cost } = checks[id];
    const notRun = reasonNotToRun(id, options, results);
    if (notRun !== undefined) {
      results.push({ id, cost, why, durationMs: 0, ...notRun });
      continue;
    }
    print(options.verbose ? `${id} ...\n` : `${id} ... `);
    const started = performance.now();
    let run: CheckRun;
    try {
      run = await runCheck(id);
    } catch (error) {
      run = {
        outcome: "failed",
        output: "",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    const durationMs = Math.round(performance.now() - started);
    const status = statusOf[run.outcome];
    const { reason } = run;
    print(
      `${options.verbose ? `${id} ` : ""}${status} in ${duration(durationMs)}\n`,
    );
    if (status === "failed" && !options.verbose && run.output !== "") {
      print(run.output.endsWith("\n") ? run.output : `${run.output}\n`);
    }
    if (reason !== undefined) print(`${id}: ${reason}\n`);
    results.push({
      id,
      cost,
      why,
      status,
      durationMs,
      ...(reason === undefined ? {} : { reason }),
    });
  }
  return results;
}

export function exitCodeOf(results: readonly Result[]): 0 | 1 | 3 {
  if (results.some(({ status }) => status === "failed")) return 1;
  if (results.some(({ status }) => status !== "passed")) return 3;
  return 0;
}

const nothingToCheck = "Nothing to check: the change set is empty.";

export function summaryOf(results: readonly Result[]): string {
  const failed = results.filter(({ status }) => status === "failed");
  const notRun = results.filter(
    ({ status }) => status !== "passed" && status !== "failed",
  );
  const ids = (some: Result[]) => some.map(({ id }) => id).join(", ");
  const total = results.length;
  if (total === 0) return nothingToCheck;
  if (failed.length > 0) {
    const alsoNotRun =
      notRun.length === 0
        ? ""
        : ` ${notRun.length} did not run: ${ids(notRun)}.`;
    return `Failed: ${failed.length} of ${plural(total, "selected check")} failed: ${ids(failed)}.${alsoNotRun}`;
  }
  if (notRun.length > 0) {
    const passed = total - notRun.length;
    return `Incomplete: ${notRun.length} of ${plural(total, "selected check")} did not run: ${ids(notRun)}.${passed === 0 ? "" : ` The other ${passed} passed.`}`;
  }
  return total === 1
    ? "Passed: the 1 selected check ran and passed."
    : `Passed: all ${total} selected checks ran and passed.`;
}

export function planSummary(selection: Plan): string {
  if (selection.checks.size === 0) return nothingToCheck;
  const costs = [...selection.checks.keys()].map((id) => checks[id].cost);
  const count = (cost: Cost) => costs.filter((each) => each === cost).length;
  return `Planned ${plural(costs.length, "check")}: ${count("fast")} fast, ${count("heavy")} heavy, ${count("ci-only")} CI only. Nothing ran.`;
}

const costLabel: Record<Cost, string> = {
  fast: "fast",
  heavy: "heavy",
  "ci-only": "CI only",
};

function commandLine(argv: readonly string[]): string {
  const words = argv.map((word) =>
    /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`,
  );
  return words.length > 14
    ? `${words.slice(0, 14).join(" ")} +${words.length - 14} more`
    : words.join(" ");
}

function describeChangeSet(changeSet: ChangeSet): string {
  switch (changeSet.source) {
    case "unknown":
      return `The change set is unknown, so every check is selected: ${changeSet.reason}.`;
    case "merged":
      return "Checking HEAD with origin/main merged into it.";
    case "arguments":
      return `Change set: ${plural(changeSet.changes.length, "path")} given on the command line.`;
    case "git":
      return changeSet.changes.length === 0
        ? `Nothing changed since the merge base with ${changeSet.base}: no commit, staged, unstaged, or untracked change.`
        : `Change set: ${plural(changeSet.changes.length, "path")} changed since the merge base with ${changeSet.base}, counting commits, staged, unstaged, and untracked files.`;
  }
}

function everythingLine(paths: readonly string[]): string {
  const shared = paths.filter(isCrossCutting);
  const unmatched = paths.filter((path) => !isCrossCutting(path));
  const causes = [
    ...(shared.length === 0
      ? []
      : [
          `a shared configuration or test harness file changed (${shortList(shared, 3)})`,
        ]),
    ...(unmatched.length === 0
      ? []
      : [`no rule matches ${shortList(unmatched, 3)}`]),
  ];
  return `Every check is selected because ${causes.join(" and ")}.`;
}

export function renderPlan(
  changeSet: ChangeSet,
  selection: Plan,
  exists: (path: string) => boolean,
): string {
  const lines = [describeChangeSet(changeSet)];
  if (changeSet.source !== "unknown" && selection.everything.length > 0) {
    lines.push(everythingLine(selection.everything));
  }
  if (selection.checks.size > 0) {
    lines.push(
      `Selected ${selection.checks.size} of ${checkOrder.length} checks:`,
    );
  }
  const width = Math.max(
    0,
    ...[...selection.checks.keys()].map((id) => id.length),
  );
  const indent = `  ${" ".repeat(width)}  ${" ".repeat(7)}  `;
  for (const [id, why] of selection.checks) {
    lines.push(
      `  ${id.padEnd(width)}  ${costLabel[checks[id].cost].padEnd(7)}  ${shortList(why, 3)}`,
    );
    const commands = commandsFor(id, selection, exists);
    if (JSON.stringify(commands) !== JSON.stringify(checks[id].local)) {
      for (const command of commands) {
        lines.push(`${indent}runs ${commandLine(command)}`);
      }
    } else if (id === "e2e" && selection.e2eAllReason !== undefined) {
      lines.push(`${indent}all: ${selection.e2eAllReason}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function renderTable(results: readonly Result[]): string {
  const header = ["check", "why", "cost", "status", "time"];
  const rows = results.map((result) => ({
    cells: [
      result.id,
      shortList(result.why, 2),
      costLabel[result.cost],
      result.status,
      result.status === "passed" || result.status === "failed"
        ? duration(result.durationMs)
        : "-",
    ],
    reason: result.reason,
  }));
  const widths = header.map((title, column) =>
    Math.max(
      title.length,
      ...rows.map(({ cells }) => cells[column]?.length ?? 0),
    ),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd();
  const reasonIndent = " ".repeat((widths[0] ?? 0) + 2);
  return `${[
    line(header),
    ...rows.flatMap(({ cells, reason }) =>
      reason === undefined
        ? [line(cells)]
        : [line(cells), `${reasonIndent}${reason}`],
    ),
  ].join("\n")}\n`;
}

export function behindNotice(changeSet: ChangeSet): string | undefined {
  if (changeSet.source !== "git" || changeSet.behind === 0) return undefined;
  return `HEAD is ${plural(changeSet.behind, "commit")} behind ${changeSet.base}; CI tests the merge with main, so merge it and run preflight again before pushing.`;
}

export function jsonReport(
  changeSet: ChangeSet,
  selection: Plan,
  results: readonly Result[],
  exitCode: number,
  summary: string,
) {
  return {
    changeSet,
    notice: behindNotice(changeSet) ?? null,
    everything: selection.everything,
    plan: [...selection.checks].map(([id, why]) => ({
      id,
      cost: checks[id].cost,
      why,
    })),
    results,
    exitCode,
    summary,
  };
}

export type Context = {
  root: string;
  scratch: string;
  env: NodeJS.ProcessEnv;
  verbose: boolean;
  echo: (text: string) => void;
  children: Set<ChildProcess>;
  stopping: boolean;
  dockerStop?: Promise<void>;
};

type Exit = {
  code: number | null;
  signal: string | null;
  output: string;
  startError?: NodeJS.ErrnoException;
};

function runCommand(
  argv: readonly string[],
  cwd: string,
  context: Context,
  env = context.env,
): Promise<Exit> {
  if (context.stopping) return new Promise<Exit>(() => {});
  const [command = "", ...args] = argv;
  if (context.verbose) {
    const place = relative(context.root, cwd);
    context.echo(
      `$ ${commandLine(argv)}${place === "" ? "" : `  (in ${place})`}\n`,
    );
  }
  return new Promise<Exit>((done) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    context.children.add(child);
    let started = false;
    let output = "";
    const take = (chunk: string) => {
      output += chunk;
      if (context.verbose) context.echo(chunk);
    };
    child.stdout.setEncoding("utf8").on("data", take);
    child.stderr.setEncoding("utf8").on("data", take);
    child.on("spawn", () => {
      started = true;
    });
    child.on("error", (startError) => {
      if (started) return;
      context.children.delete(child);
      done({ code: null, signal: null, output, startError });
    });
    child.on("close", (code, signal) => {
      if (!context.stopping) context.children.delete(child);
      done({ code, signal, output });
    });
  }).catch((startError: NodeJS.ErrnoException) => ({
    code: null,
    signal: null,
    output: "",
    startError,
  }));
}

function runOf(argv: readonly string[], exit: Exit): CheckRun {
  const { code, signal, output, startError } = exit;
  if (code === 0) return { outcome: "passed", output };
  const command = commandLine(argv);
  if (startError !== undefined) {
    return {
      outcome: "unavailable",
      output,
      reason: `${command} could not start: ${startError.message}`,
    };
  }
  return {
    outcome: "failed",
    output,
    reason: `${command} ${signal === null ? `exited with code ${code}` : `was stopped by ${signal}`}`,
  };
}

export async function runCommands(
  commands: readonly string[][],
  context: Context,
  env = context.env,
): Promise<CheckRun> {
  const runs: CheckRun[] = [];
  for (const argv of commands) {
    runs.push(runOf(argv, await runCommand(argv, context.root, context, env)));
  }
  const worst = (["failed", "unavailable"] as const).find((outcome) =>
    runs.some((run) => run.outcome === outcome),
  );
  const reasons = runs.flatMap(({ reason }) =>
    reason === undefined ? [] : [reason],
  );
  return {
    outcome: worst ?? "passed",
    output: runs.map(({ output }) => output).join(""),
    ...(reasons.length === 0 ? {} : { reason: reasons.join("; ") }),
  };
}

function diffHead(expected: string, generated: string): string {
  if (!existsSync(expected)) return `${expected} does not exist.\n`;
  const { stdout } = spawnSync(
    "git",
    ["diff", "--no-index", "--no-color", "-U1", "--", expected, generated],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  const lines = stdout.split("\n").filter((line) => line !== "");
  const shown = lines.slice(0, 20);
  if (lines.length > shown.length) {
    shown.push(`... ${lines.length - shown.length} more diff lines`);
  }
  return `${shown.join("\n")}\n`;
}

const generatedFiles = {
  openapi: "packages/schema/openapi.json",
  "mcp-tools": "packages/mcp/tools.json",
} as const;

export async function checkGeneratedFile(
  id: keyof typeof generatedFiles,
  context: Context,
  expected = join(context.root, generatedFiles[id]),
): Promise<CheckRun> {
  const file = generatedFiles[id];
  const generated = join(context.scratch, basename(file));
  const argv = [...(checks[id].local[0] ?? []), generated];
  const run = runOf(argv, await runCommand(argv, context.root, context));
  if (run.outcome !== "passed") return run;
  if (!existsSync(generated)) {
    return {
      outcome: "failed",
      output: run.output,
      reason: `the writer wrote no file at ${generated}`,
    };
  }
  if (
    existsSync(expected) &&
    readFileSync(expected).equals(readFileSync(generated))
  ) {
    return run;
  }
  const fix = checks[id].ciCommands[0];
  return {
    outcome: "failed",
    output: `${run.output}${diffHead(expected, generated)}Fix: ${fix}\n`,
    reason: `${file} differs from what the code generates. Run ${fix} and commit the result.`,
  };
}

function filesIn(directory: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const name of readdirSync(directory, {
    recursive: true,
    encoding: "utf8",
  })) {
    const path = join(directory, name);
    if (statSync(path).isFile())
      files.set(name.split(sep).join("/"), readFileSync(path));
  }
  return files;
}

function differences(
  before: Map<string, Buffer>,
  after: Map<string, Buffer>,
): string[] {
  return [...new Set([...before.keys(), ...after.keys()])]
    .sort()
    .flatMap((name) => {
      const was = before.get(name);
      const now = after.get(name);
      if (was === undefined) return [`new ${name}`];
      if (now === undefined) return [`removed ${name}`];
      return was.equals(now) ? [] : [`changed ${name}`];
    });
}

const noSchemaChange = "No schema changes, nothing to migrate";

function migrationConfigSource(
  serverConfig: string,
  schema: readonly string[],
  out: string,
): string {
  return [
    `import config from ${JSON.stringify(pathToFileURL(serverConfig).href)};`,
    `export default { ...config, out: ${JSON.stringify(out)}, schema: ${JSON.stringify(schema)} };`,
    "",
  ].join("\n");
}

const serverConfigReader = [
  `import { resolve } from "node:path";`,
  "const { default: config } = await import(process.argv[1]);",
  `const out = resolve(typeof config?.out === "string" ? config.out : "drizzle");`,
  "const schema = [config?.schema].flat().map((path) => resolve(path));",
  `process.stdout.write("\\n" + JSON.stringify({ out, schema }));`,
].join("\n");

function serverConfigPaths(
  server: string,
  serverConfig: string,
  env: NodeJS.ProcessEnv,
): { out: string; schema: string[] } {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      serverConfigReader,
      pathToFileURL(serverConfig).href,
    ],
    { cwd: server, env, encoding: "utf8" },
  );
  if (status !== 0) {
    throw new Error(`${serverConfig} could not be read: ${stderr.trim()}`);
  }
  return JSON.parse(stdout.slice(stdout.lastIndexOf("\n") + 1));
}

function isInside(parent: string, path: string): boolean {
  const way = relative(parent, path);
  return (
    way !== "" &&
    !isAbsolute(way) &&
    way !== ".." &&
    !way.startsWith(`..${sep}`)
  );
}

function hasSymbolicLink(directory: string): boolean {
  return readdirSync(directory, { recursive: true, encoding: "utf8" }).some(
    (name) => lstatSync(join(directory, name)).isSymbolicLink(),
  );
}

export async function checkMigrations(
  context: Context,
  server = join(context.root, "apps/server"),
  serverConfig = join(server, "drizzle.config.ts"),
): Promise<CheckRun> {
  const { out: history, schema } = serverConfigPaths(
    server,
    serverConfig,
    context.env,
  );
  const repository = realpathSync(context.root);
  const shown = isInside(repository, history)
    ? relative(repository, history)
    : history;
  if (
    !(isInside(repository, history) || isInside(realpathSync(server), history))
  ) {
    return {
      outcome: "unavailable",
      output: "",
      reason: `the drizzle config's out folder ${shown} is outside the repository, so CI does not check it`,
    };
  }
  if (!existsSync(history) || !statSync(history).isDirectory()) {
    return {
      outcome: "unavailable",
      output: "",
      reason: `the drizzle config's out folder ${shown} is not a directory`,
    };
  }
  const drizzleKitHome = realpathSync(join(context.root, "apps/server"));
  const scratch = realpathSync(context.scratch);
  const generated = join(scratch, "drizzle");
  cpSync(history, generated, { recursive: true, dereference: true });
  if (
    !isInside(scratch, realpathSync(generated)) ||
    hasSymbolicLink(generated)
  ) {
    return {
      outcome: "unavailable",
      output: "",
      reason: `the copy of ${shown} in ${scratch} holds a symbolic link, so drizzle-kit could write outside it`,
    };
  }
  const config = join(scratch, "drizzle.config.mjs");
  writeFileSync(
    config,
    migrationConfigSource(
      serverConfig,
      schema,
      relative(drizzleKitHome, generated),
    ),
  );
  const copied = filesIn(generated);
  const argv = ["pnpm", "exec", "drizzle-kit", "generate", "--config", config];
  const run = runOf(argv, await runCommand(argv, drizzleKitHome, context));
  if (run.outcome === "unavailable") return run;
  const drift = differences(copied, filesIn(generated));
  if (drift.length > 0) {
    const fix = checks.migrations.ciCommands[0];
    return {
      outcome: "failed",
      output: `${run.output}drizzle-kit would change ${shown}:\n${drift.map((line) => `  ${line}\n`).join("")}Fix: ${fix}\n`,
      reason: `${shown} does not match the database schema. Run ${fix} and commit the new migration.`,
    };
  }
  if (run.outcome === "passed" && run.output.includes(noSchemaChange)) {
    return run;
  }
  return {
    outcome: "failed",
    output: run.output,
    reason: `drizzle-kit did not report "${noSchemaChange}"${run.reason === undefined ? "" : ` (${run.reason})`}`,
  };
}

function migrationsIn(files: string[], journal: string): string[] {
  const { entries } = JSON.parse(journal);
  return files
    .filter((file) => file.endsWith(".sql"))
    .map((file) => {
      const tag = basename(file, ".sql");
      const entry = entries.find((each: { tag: string }) => each.tag === tag);
      return `${tag} (${entry ? new Date(entry.when).toISOString() : "not in the journal"})`;
    });
}

export function reusedMigrationNumbers(
  root: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const git = gitOutputIn(root, env);
  const folder = "apps/server/drizzle";
  const journal = `${folder}/meta/_journal.json`;
  const onMain = migrationsIn(
    lines(git("ls-tree", "--name-only", mainRef, `${folder}/`)),
    git("show", `${mainRef}:${journal}`),
  );
  const number = (migration: string) => Number.parseInt(migration, 10);
  return migrationsIn(
    readdirSync(join(root, folder)),
    readFileSync(join(root, journal), "utf8"),
  ).flatMap((here) =>
    onMain
      .filter((main) => number(main) === number(here) && main !== here)
      .map((main) => `${here} has the number of ${main} on origin/main`),
  );
}

export async function checkMerged(context: Context): Promise<CheckRun> {
  const { root, scratch, env } = context;
  const merged = join(scratch, "merged");
  const mergeEnv = { ...env, GIT_INDEX_FILE: join(scratch, "merged.index") };
  const { status, stdout, stderr } = gitIn(root, mergeEnv)(
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    "-z",
    "HEAD",
    mainRef,
  );
  const [tree = "", ...conflicts] = stdout.split("\0").filter(Boolean);
  if (status !== 0) {
    const reason = `origin/main does not merge into HEAD: ${conflicts.join(", ") || stderr.trim()}`;
    return { outcome: "failed", output: "", reason };
  }
  const git = gitOutputIn(root, mergeEnv);
  git("read-tree", tree);
  git("checkout-index", "--all", `--prefix=${merged}/`);
  const store = await runCommand(["pnpm", "store", "path"], root, context);
  const install = [
    "pnpm",
    "install",
    "--frozen-lockfile",
    "--prefer-offline",
    `--store-dir=${store.output.trim()}`,
  ];
  const run = runOf(install, await runCommand(install, merged, context));
  if (run.outcome !== "passed") return run;
  const typecheck = ["pnpm", "typecheck"];
  return runOf(typecheck, await runCommand(typecheck, merged, context));
}

function lines(output: string): string[] {
  return output.split("\n").filter((line) => line !== "");
}

export function whyApiCheckCannotCompare(
  root: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const git = gitIn(root, env);
  const shallow = git("rev-parse", "--is-shallow-repository");
  if (shallow.status !== 0) {
    return `git rev-parse failed: ${shallow.stderr.trim()}`;
  }
  if (shallow.stdout.trim() !== "false") {
    return "this clone is shallow, so the previous release is unknown; run git fetch --unshallow --tags";
  }
  const merged = git("tag", "--merged", "HEAD");
  const atHead = git("tag", "--points-at", "HEAD");
  if (merged.status !== 0 || atHead.status !== 0) {
    return `git tag failed: ${merged.stderr.trim()}${atHead.stderr.trim()}`;
  }
  return previousReleaseTag(lines(merged.stdout), lines(atHead.stdout)) ===
    undefined
    ? "no release tag before HEAD is in this clone, so pnpm api:check would compare with nothing; run git fetch --tags"
    : undefined;
}

export async function checkApi(context: Context): Promise<CheckRun> {
  const cannotCompare = whyApiCheckCannotCompare(context.root, context.env);
  if (cannotCompare !== undefined) {
    return { outcome: "unavailable", output: "", reason: cannotCompare };
  }
  return runCommands(checks["api-check"].local, context);
}

function subdirectories(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
    .map((entry) => join(directory, entry.name));
}

function descendants(directory: string): string[] {
  return [directory, ...subdirectories(directory).flatMap(descendants)];
}

function directoriesMatching(root: string, glob: string): string[] {
  let found = [root];
  for (const segment of glob.split("/")) {
    if (segment === "" || segment === ".") continue;
    found = found.flatMap((directory) =>
      segment === "**"
        ? descendants(directory)
        : subdirectories(directory).filter((path) =>
            globPattern(segment).test(basename(path)),
          ),
    );
  }
  return found;
}

function workspacePackageNames(root: string): Set<unknown> {
  const workspace = parse(
    readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
  );
  const globs: string[] = workspace?.packages ?? [];
  const matching = (excluded: boolean) =>
    globs
      .filter((glob) => glob.startsWith("!") === excluded)
      .flatMap((glob) => directoriesMatching(root, glob.replace(/^!/, "")));
  const excluded = new Set(matching(true));
  return new Set(
    [root, ...matching(false)]
      .filter(
        (directory) =>
          !excluded.has(directory) &&
          existsSync(join(directory, "package.json")),
      )
      .map(
        (directory) =>
          JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
            .name,
      ),
  );
}

function filtersIn(
  argv: readonly string[],
  scripts: Readonly<Record<string, string>>,
  followed: Set<string>,
): string[] {
  if (argv[0] !== "pnpm") return [];
  const filters = argv.flatMap((word, index) =>
    word === "--filter" || word === "-F"
      ? [argv[index + 1] ?? ""]
      : word.startsWith("--filter=")
        ? [word.slice("--filter=".length)]
        : [],
  );
  const words = argv.slice(1).filter((word) => !word.startsWith("-"));
  const script = words[0] === "run" ? words[1] : words[0];
  if (
    filters.length > 0 ||
    script === undefined ||
    !Object.hasOwn(scripts, script) ||
    followed.has(script)
  ) {
    return filters;
  }
  followed.add(script);
  return (scripts[script] ?? "").split(/&&|\|\||[;|&]/).flatMap((command) =>
    filtersIn(
      command.split(/\s+/).filter((word) => word !== ""),
      scripts,
      followed,
    ),
  );
}

export function missingFilterPackages(
  root: string,
  commands: readonly (readonly string[])[],
): string[] {
  const { scripts = {} } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const followed = new Set<string>();
  const filters = commands.flatMap((argv) =>
    filtersIn(argv, scripts, followed),
  );
  if (filters.length === 0) return [];
  const names = workspacePackageNames(root);
  return [...new Set(filters)].filter((name) => !names.has(name));
}

export function checkRunner(
  selection: Plan,
  context: Context,
  exists: (path: string) => boolean,
): RunCheck {
  return async (id) => {
    const missing = missingFilterPackages(
      context.root,
      commandsFor(id, selection, exists),
    );
    if (missing.length > 0) {
      return {
        outcome: "unavailable",
        output: "",
        reason: `no package in pnpm-workspace.yaml is named ${missing.join(", ")}, so pnpm --filter ${missing[0]} would run nothing`,
      };
    }
    if (id === "openapi" || id === "mcp-tools") {
      return checkGeneratedFile(id, context);
    }
    if (id === "merged" || id === "migrations") {
      const git = gitIn(context.root, context.env);
      if (git("rev-parse", "--verify", mainRef).status !== 0) {
        const reason = "origin/main did not resolve; run git fetch origin main";
        return { outcome: "unavailable", output: "", reason };
      }
    }
    if (id === "merged") return checkMerged(context);
    if (id === "migrations") {
      const reused = reusedMigrationNumbers(context.root, context.env);
      return reused.length === 0
        ? checkMigrations(context)
        : { outcome: "failed", output: "", reason: reused.join("; ") };
    }
    if (id === "api-check") return checkApi(context);
    const commands = commandsFor(id, selection, exists);
    if (commands[0]?.[0] === "scripts/e2e.sh") {
      const probe = await runCommands([["docker", "info"]], context);
      if (probe.outcome !== "passed")
        return { ...probe, outcome: "unavailable" };
    }
    const run = await runCommands(commands, context);
    const onlyRelated = commands.length === 1 && commands[0]?.[3] === "related";
    return run.outcome === "passed" &&
      onlyRelated &&
      run.output.includes(noAffectedTests)
      ? {
          ...run,
          outcome: "unavailable",
          reason:
            "no test imports the changed files, so vitest ran no test; CI runs every test",
        }
      : run;
  };
}

const noAffectedTests = "No affected test files found";

function signalGroup(group: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-group, signal);
    return true;
  } catch {
    return false;
  }
}

async function untilEmpty(groups: number[], graceMs: number): Promise<void> {
  const deadline = performance.now() + graceMs;
  while (
    groups.some((group) => signalGroup(group, 0)) &&
    performance.now() < deadline
  ) {
    await delay(20);
  }
}

export async function stopChildren(
  children: ReadonlySet<ChildProcess>,
  signal: NodeJS.Signals,
  graceMs: number,
): Promise<void> {
  const groups = [...children].flatMap(({ pid }) =>
    pid === undefined ? [] : [pid],
  );
  for (const group of groups) signalGroup(group, signal);
  await untilEmpty(groups, graceMs);
  const outlasting = groups.filter((group) => signalGroup(group, 0));
  for (const group of outlasting) signalGroup(group, "SIGKILL");
  await untilEmpty(outlasting, graceMs);
}

export async function stopRun(
  context: Context,
  signal: NodeJS.Signals,
  graceMs: number,
): Promise<void> {
  const again = context.stopping;
  context.stopping = true;
  if (
    [...context.children].some((child) => child.spawnfile === "scripts/e2e.sh")
  ) {
    context.dockerStop ??= stopChildren(context.children, signal, graceMs);
    await context.dockerStop;
  } else {
    await stopChildren(context.children, signal, again ? 1000 : graceMs);
  }
  rmSync(context.scratch, { recursive: true, force: true });
}

const stopGraceMs = 20_000;

const signalExitCodes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

async function main(): Promise<void> {
  const parsed = parseArguments(process.argv.slice(2));
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n\n${usage}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(usage);
    return;
  }
  const root = repository;
  const invokedFrom = process.env.INIT_CWD ?? process.cwd();
  const exists = (path: string) => existsSync(join(root, path));
  const changeSet: ChangeSet =
    parsed.paths.length > 0
      ? {
          source: "arguments",
          changes: parsed.paths.map((given) => {
            const path = relative(root, resolve(invokedFrom, given))
              .split(sep)
              .join("/");
            const kind =
              parsed.planOnly || exists(path) ? "modified" : "deleted";
            return { path, kind };
          }),
        }
      : parsed.merged
        ? { source: "merged" }
        : collectChangeSet(root, parsed.base);
  const selection =
    changeSet.source === "unknown"
      ? planForUnknownChange(changeSet.reason)
      : changeSet.source === "merged"
        ? planForMerged
        : plan(changeSet.changes, readFormalPaths(root), root);
  const echo = (text: string) => {
    (parsed.json ? process.stderr : process.stdout).write(text);
  };
  const finish = (results: Result[], exitCode: number, summary: string) => {
    if (parsed.json) {
      process.stdout.write(
        `${JSON.stringify(jsonReport(changeSet, selection, results, exitCode, summary), null, 2)}\n`,
      );
    } else {
      const notice = behindNotice(changeSet);
      echo(
        `${notice === undefined ? "" : `\n${notice}\n`}${results.length > 0 ? `\n${renderTable(results)}\n` : ""}${summary}\n`,
      );
    }
    process.exitCode = exitCode;
  };

  if (!parsed.json) echo(`${renderPlan(changeSet, selection, exists)}\n`);
  if (parsed.planOnly || selection.checks.size === 0) {
    finish([], 0, planSummary(selection));
    return;
  }

  const scratch = mkdtempSync(join(tmpdir(), "resolay-preflight-"));
  const context: Context = {
    root,
    scratch,
    env: process.env,
    verbose: parsed.verbose,
    echo,
    children: new Set(),
    stopping: false,
  };
  for (const [signal, code] of Object.entries(signalExitCodes)) {
    process.on(signal, async () => {
      await stopRun(context, signal as NodeJS.Signals, stopGraceMs);
      process.exit(code);
    });
  }
  try {
    const results = await runChecks(
      selection,
      parsed,
      checkRunner(selection, context, exists),
      echo,
    );
    finish(results, exitCodeOf(results), summaryOf(results));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
