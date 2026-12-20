import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Change,
  type ChangeKind,
  type CheckId,
  type Cost,
  checkOrder,
  checks,
  crossCutting,
  formalPullRequestPaths,
  inArea,
  type Plan,
  plan,
  planForUnknownChange,
  vitestOptions,
} from "./preflight-rules.ts";

const repository = fileURLToPath(new URL("..", import.meta.url));

const usage = `Usage: pnpm preflight [options] [path ...]

Runs the fast CI checks that a change needs and names the others.
The change is every path changed since the merge base with origin/main,
or main when there is no origin/main: commits, staged, unstaged, and
untracked files. Paths given on the command line replace it.

Options:
  --plan          print the plan and run nothing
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
  paths: string[];
  base: string | undefined;
  heavy: boolean;
  only: CheckId[] | undefined;
  skip: CheckId[];
  failFast: boolean;
  verbose: boolean;
  json: boolean;
};

type Switch = "help" | "planOnly" | "heavy" | "failFast" | "verbose" | "json";

const switches = new Map<string, Switch>([
  ["--help", "help"],
  ["-h", "help"],
  ["--plan", "planOnly"],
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
  return options;
}

export type ChangeSet =
  | { source: "arguments"; changes: Change[] }
  | { source: "git"; base: string; behind: number; changes: Change[] }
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

export function collectChangeSet(
  root: string,
  base: string | undefined,
): ChangeSet {
  const git = (...args: string[]) =>
    spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  const tried = base === undefined ? ["origin/main", "main"] : [base];
  const ref = tried.find(
    (candidate) =>
      git("rev-parse", "--verify", "--quiet", `${candidate}^{commit}`)
        .status === 0,
  );
  if (ref === undefined) {
    return {
      source: "unknown",
      reason: `no commit to compare with, ${tried.join(" and ")} did not resolve`,
    };
  }
  const committed = git("diff", "--name-status", "-M", "-z", `${ref}...HEAD`);
  if (committed.status !== 0) {
    return {
      source: "unknown",
      reason: `git diff ${ref}...HEAD failed: ${committed.stderr.trim()}`,
    };
  }
  const output = (...args: string[]) => {
    const result = git(...args);
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
    }
    return result.stdout;
  };
  const untracked = output("ls-files", "--others", "--exclude-standard", "-z")
    .split("\0")
    .filter((path) => path !== "")
    .map((path): Change => ({ path, kind: "added" }));
  return {
    source: "git",
    base: ref,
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
  const { projects, related } = selection.tests;
  const relatedOnDisk = related.filter(exists);
  const commands = [
    ...(projects.length === 0
      ? []
      : [vitest("run", ...projects.map((project) => `--project=${project}`))]),
    ...(relatedOnDisk.length === 0
      ? []
      : [
          [
            ...vitest("related", "--run", "--passWithNoTests"),
            ...projects.map((project) => `--project=!${project}`),
            ...relatedOnDisk,
          ],
        ]),
  ];
  return selection.everything.length > 0 || commands.length === 0
    ? checks.tests.local
    : commands;
}

export function commandsFor(
  id: CheckId,
  selection: Plan,
  exists: (path: string) => boolean,
): string[][] {
  if (id === "tests") return testCommands(selection, exists);
  const specs = id === "e2e" ? (selection.e2eSpecs ?? []) : [];
  return checks[id].local.map((argv) => [...argv, ...specs]);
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
  passed: boolean;
  output: string;
  reason?: string;
  ranNothingBecause?: string;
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
      reason: `needs ${needs.check} to pass first, because ${needs.because}, and ${needs.check} ${needed?.status === "failed" ? "failed" : "did not run"}`,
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
        passed: false,
        output: "",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    const durationMs = Math.round(performance.now() - started);
    const status: Status = !run.passed
      ? "failed"
      : run.ranNothingBecause === undefined
        ? "passed"
        : "not run: unavailable";
    const reason = run.ranNothingBecause ?? run.reason;
    print(
      `${options.verbose ? `${id} ` : ""}${status} in ${duration(durationMs)}\n`,
    );
    if (!run.passed) {
      if (!options.verbose && run.output !== "") {
        print(run.output.endsWith("\n") ? run.output : `${run.output}\n`);
      }
    }
    if (status !== "passed" && reason !== undefined) {
      print(`${id}: ${reason}\n`);
    }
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
    case "arguments":
      return `Change set: ${plural(changeSet.changes.length, "path")} given on the command line.`;
    case "git":
      return changeSet.changes.length === 0
        ? `Nothing changed since the merge base with ${changeSet.base}: no commit, staged, unstaged, or untracked change.`
        : `Change set: ${plural(changeSet.changes.length, "path")} changed since the merge base with ${changeSet.base}, counting commits, staged, unstaged, and untracked files.`;
  }
}

function everythingLine(paths: readonly string[]): string {
  const shared = paths.filter((path) => inArea(path, crossCutting));
  const unmatched = paths.filter((path) => !inArea(path, crossCutting));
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
  return `Every check is selected because ${causes.join(" and ")}. Formal still follows the paths in formal.yml.`;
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
  verbose: boolean;
  echo: (text: string) => void;
  children: Set<ChildProcess>;
  stopping: boolean;
};

type Exit = { code: number | null; signal: string | null; output: string };

function runCommand(
  argv: readonly string[],
  cwd: string,
  context: Context,
): Promise<Exit> {
  if (context.stopping) return new Promise<Exit>(() => {});
  const [command = "", ...args] = argv;
  if (context.verbose) {
    const place = relative(context.root, cwd);
    context.echo(
      `$ ${commandLine(argv)}${place === "" ? "" : `  (in ${place})`}\n`,
    );
  }
  return new Promise((done) => {
    const child = spawn(command, args, {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    context.children.add(child);
    let output = "";
    const take = (chunk: string) => {
      output += chunk;
      if (context.verbose) context.echo(chunk);
    };
    child.stdout.setEncoding("utf8").on("data", take);
    child.stderr.setEncoding("utf8").on("data", take);
    child.on("error", (error) => {
      context.children.delete(child);
      done({ code: null, signal: null, output: `${output}${error.message}\n` });
    });
    child.on("close", (code, signal) => {
      context.children.delete(child);
      done({ code, signal, output });
    });
  });
}

function exitText(argv: readonly string[], exit: Exit): string {
  const how =
    exit.signal !== null
      ? `was stopped by ${exit.signal}`
      : exit.code === null
        ? "could not start"
        : `exited with code ${exit.code}`;
  return `${commandLine(argv)} ${how}`;
}

async function runCommands(
  commands: readonly string[][],
  context: Context,
): Promise<CheckRun> {
  let output = "";
  const failures: string[] = [];
  for (const argv of commands) {
    const exit = await runCommand(argv, context.root, context);
    output += exit.output;
    if (exit.code !== 0) failures.push(exitText(argv, exit));
  }
  return failures.length === 0
    ? { passed: true, output }
    : { passed: false, output, reason: failures.join("; ") };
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
  const exit = await runCommand(argv, context.root, context);
  if (exit.code !== 0) {
    return { passed: false, output: exit.output, reason: exitText(argv, exit) };
  }
  if (!existsSync(generated)) {
    return {
      passed: false,
      output: exit.output,
      reason: `the writer wrote no file at ${generated}`,
    };
  }
  if (
    existsSync(expected) &&
    readFileSync(expected).equals(readFileSync(generated))
  ) {
    return { passed: true, output: exit.output };
  }
  const fix = checks[id].ciCommands[0];
  return {
    passed: false,
    output: `${exit.output}${diffHead(expected, generated)}Fix: ${fix}\n`,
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

const migrationsFolder = "apps/server/drizzle";
const noSchemaChange = "No schema changes, nothing to migrate";

export const drizzleConfig = {
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  casing: "snake_case",
} as const;

export async function checkMigrations(
  context: Context,
  migrations = join(context.root, migrationsFolder),
): Promise<CheckRun> {
  const server = join(context.root, "apps/server");
  const generated = join(context.scratch, "drizzle");
  cpSync(migrations, generated, { recursive: true });
  const argv = [
    "pnpm",
    "exec",
    "drizzle-kit",
    "generate",
    ...Object.entries(drizzleConfig).flatMap(([flag, value]) => [
      `--${flag}`,
      value,
    ]),
    "--out",
    relative(realpathSync(server), realpathSync(generated)),
  ];
  const exit = await runCommand(argv, server, context);
  const drift = differences(filesIn(migrations), filesIn(generated));
  if (drift.length > 0) {
    const fix = checks.migrations.ciCommands[0];
    return {
      passed: false,
      output: `${exit.output}drizzle-kit would change ${migrationsFolder}:\n${drift.map((line) => `  ${line}\n`).join("")}Fix: ${fix}\n`,
      reason: `${migrationsFolder} does not match the database schema. Run ${fix} and commit the new migration.`,
    };
  }
  if (exit.code === 0 && exit.output.includes(noSchemaChange)) {
    return { passed: true, output: exit.output };
  }
  return {
    passed: false,
    output: exit.output,
    reason: `drizzle-kit did not report "${noSchemaChange}" (${exitText(argv, exit)})`,
  };
}

function checkRunner(
  selection: Plan,
  context: Context,
  exists: (path: string) => boolean,
): RunCheck {
  return async (id) => {
    if (id === "openapi" || id === "mcp-tools") {
      return checkGeneratedFile(id, context);
    }
    if (id === "migrations") return checkMigrations(context);
    const commands = commandsFor(id, selection, exists);
    const run = await runCommands(commands, context);
    const onlyRelated = commands.length === 1 && commands[0]?.[3] === "related";
    return run.passed && onlyRelated && run.output.includes(noAffectedTests)
      ? {
          ...run,
          ranNothingBecause:
            "no test imports the changed files, so vitest ran no test; CI runs every test",
        }
      : run;
  };
}

const noAffectedTests = "No affected test files found";

function stopChildren(
  children: Set<ChildProcess>,
  signal: NodeJS.Signals,
): Promise<unknown[]> {
  return Promise.all(
    [...children].map((child) => {
      const closed = new Promise((done) => child.once("close", done));
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
        } catch {
          child.kill(signal);
        }
      }
      return closed;
    }),
  );
}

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
      : collectChangeSet(root, parsed.base);
  const selection =
    changeSet.source === "unknown"
      ? planForUnknownChange(changeSet.reason)
      : plan(changeSet.changes, formalPullRequestPaths(root));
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
    verbose: parsed.verbose,
    echo,
    children: new Set(),
    stopping: false,
  };
  const stop = (code: number) => {
    rmSync(scratch, { recursive: true, force: true });
    process.exit(code);
  };
  for (const [signal, code] of Object.entries(signalExitCodes)) {
    process.on(signal, async () => {
      if (context.stopping) {
        await stopChildren(context.children, "SIGKILL");
        stop(code);
      }
      context.stopping = true;
      await stopChildren(context.children, signal as NodeJS.Signals);
      stop(code);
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
