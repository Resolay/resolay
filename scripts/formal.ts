import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import {
  checks,
  type Expected,
  type Inventory,
  inventory,
  type RecordingPath,
} from "./formal-checks.ts";
import { domainCases } from "./formal-projections.ts";
import { formatCall, orderedCalls, traceSteps } from "./formal-witness.ts";

type CheckerResult = {
  status: number | null;
  output: string;
  error?: NodeJS.ErrnoException | undefined;
};

const timeoutMs = 180_000;
const stateLine =
  /^([\d,]+) states generated, ([\d,]+) distinct states found, ([\d,]+) states left on queue\.$/m;
const realmPreparation =
  /^tla-ts prepares JS\.tla for this Node's realm(?: on Node \d+\.\d+\.\d+, which takes several seconds; the prebuilt runtime holds another realm)?$/;
const skippedOrUnsupported =
  /^(?:\s*(?:warning\b|tla-ts\b)|.*\b(?:skipped|skipping|unsupported)\b)/i;

function stateCount(count: string | undefined): number | null {
  return count === undefined ? null : Number(count.replaceAll(",", ""));
}

function inventoryFailure(
  expected: Inventory,
  output: string,
): string | undefined {
  const frame =
    /^---- MODULE Frame ----\r?\n([\s\S]*?)^====\r?\n([\s\S]*?)(?=^TLC2 |^Checking |^tla-ts |(?![\s\S]))/m.exec(
      output,
    );
  const next = /^Next ==([^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*)/m.exec(
    frame?.[1] ?? "",
  )?.[1];
  if (next === undefined || !frame?.[2]?.includes("SPECIFICATION Spec")) {
    return "checker frame is missing or unreadable";
  }
  if (/^ASSUME\b/m.test(frame?.[1] ?? "")) {
    return "checker frame contains unexpected assumptions";
  }
  const actions = next
    .trim()
    .split(/\r?\n/)
    .flatMap((line) => {
      const name = /(?:^|:\s*)([A-Za-z_]\w*)(?:\(.*\))?$/.exec(
        line.trim().replace(/^\\\/\s*/, ""),
      )?.[1];
      return name && name !== "FALSE" ? [name] : [];
    });
  const invariants =
    /^INVARIANTS?\s*\r?\n((?:[ \t]+\w+[ \t]*(?:\r?\n|$))*)/m
      .exec(frame[2])?.[1]
      ?.trim()
      .split(/\s+/)
      .filter(Boolean) ?? [];
  for (const [category, actual] of [
    ["actions", actions],
    ["invariants", invariants],
  ] as const) {
    const wanted = expected[category];
    const missing = wanted.filter((name) => !actual.includes(name));
    const unexpected = actual.filter(
      (name, index) => !wanted.includes(name) || actual.indexOf(name) !== index,
    );
    if (missing.length || unexpected.length) {
      return `checker ${category} differ (missing ${missing.join(", ") || "none"}; unexpected ${unexpected.join(", ") || "none"})`;
    }
  }
  return undefined;
}

export function classifyCheck(expected: Expected, run: CheckerResult) {
  const output = stripVTControlCharacters(run.output);
  const lines = output.split(/\r?\n/);
  const states = stateLine.exec(output);
  const distinct = stateCount(states?.[2]);
  const steps = traceSteps(output);
  const actions = steps.filter((step) => step.name !== "Initial");
  const frameFailure = inventoryFailure(expected.inventory, output);
  let failure: string | undefined;
  let result = "PASS";
  if (run.error?.code === "ETIMEDOUT") {
    failure = "timed out";
  } else if (run.error) {
    failure = run.error.message;
  } else if (
    lines.some(
      (line) => skippedOrUnsupported.test(line) && !realmPreparation.test(line),
    )
  ) {
    failure = "checker reported an export or support issue";
  } else if (frameFailure) {
    failure = frameFailure;
  } else if ("invariant" in expected) {
    const violations = [
      ...output.matchAll(
        /^(?:Error: )?Invariant (\S+) is violated(?:\.| by the initial state:)\r?$/gm,
      ),
    ].map((match) => match[1]);
    if (
      run.status !== expected.status ||
      violations.length !== 1 ||
      violations[0] !== expected.invariant
    ) {
      failure = `expected exit ${expected.status} and only ${expected.invariant}, got exit ${run.status} with ${violations.join(", ") || "no violation"}`;
    } else if (
      distinct === null ||
      distinct < 3 ||
      actions.length < 2 ||
      !orderedCalls(expected.trace, actions)
    ) {
      failure = `expected a nontrivial trace containing ${expected.trace.join(" → ")}`;
    } else {
      const last = steps.at(-1);
      const before = steps.at(-2);
      const missingEvidence = expected.evidence.find(
        (evidence) =>
          !last || !before || !evidence.matches(last, before, steps),
      );
      if (missingEvidence) {
        failure = `witness did not show ${missingEvidence.description}`;
      } else {
        const label =
          expected.kind === "coverage"
            ? "REACHED"
            : expected.kind === "counterexample"
              ? "KNOWN VIOLATION"
              : "REJECTED";
        result = `${label} (exit ${run.status}, ${expected.invariant})`;
      }
    }
  } else if (run.status !== 0) {
    failure = `checker exit ${run.status}`;
  } else if (
    !output.includes("Model checking completed. No error has been found.") ||
    stateCount(states?.[3]) !== 0
  ) {
    failure = "search did not complete";
  } else if (distinct === null || distinct < expected.minimumStates) {
    failure = `expected at least ${expected.minimumStates} distinct states`;
  }
  return { distinct, result, failure, actions: actions.map(formatCall) };
}

type RunEntry = [
  file: string,
  expected: Expected,
  recordingPath?: RecordingPath,
];

function entryPath(file: string, recordingPath?: RecordingPath): string {
  const path = `formal/${file.slice("formal/".length).replaceAll("/", "-")}`;
  return recordingPath
    ? path.replace(".tla.ts", `-${recordingPath}.tla.ts`)
    : path;
}

function fillDeclaration(
  source: string,
  marker: string,
  declaration: string,
  value: object | boolean | string,
): string {
  if (source.split(marker).length !== 2)
    throw new Error(`Missing model declaration: ${marker}`);
  return source.replace(
    marker,
    () => `${declaration} ${JSON.stringify(value)};`,
  );
}

async function stageModels(
  root: string,
  cwd: string,
  entries: RunEntry[],
): Promise<unknown[]> {
  const cases = await domainCases();
  const projections = {
    "formal/handoff.tla.ts": {
      marker: "const taskWrites: Record<string, PatchCase> = {};",
      declaration: "const taskWrites: Record<string, PatchCase> =",
      value: cases.taskWrites,
    },
    "formal/graph.tla.ts": {
      marker: "const realWrites: Cases = { dependency: {}, parent: {} };",
      declaration: "const realWrites: Cases =",
      value: cases.graph,
    },
  } as const;
  mkdirSync(join(cwd, "formal"));
  symlinkSync(join(root, "apps"), join(cwd, "apps"), "dir");
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  for (const helper of ["graph-inputs.ts", "handoff-payload.ts"]) {
    const path = `formal/${helper}`;
    writeFileSync(join(cwd, path), readFileSync(join(root, path)));
  }
  for (const [file, expected, recordingPath] of entries) {
    const search = expected.search;
    const model = "model" in expected ? expected.model : search?.model;
    const base = model ? `formal/${model}.tla.ts` : file;
    let source = readFileSync(join(root, base), "utf8");
    if (search) {
      const marker = 'const search = "all" as Search;';
      if (
        file !== base &&
        ("minimumStates" in expected || expected.kind === "counterexample") &&
        readFileSync(join(root, file), "utf8").trim() !==
          `export * from "../${search.model}.tla.ts";`
      ) {
        throw new Error(`Missing model re-export in ${file}`);
      }
      if (source.split(marker).length !== 2)
        throw new Error(`Missing search declaration in ${base}`);
      source = source.replace(
        marker,
        `const search = "${search.branch}" as Search;`,
      );
    }
    const projection = projections[base as keyof typeof projections];
    if (projection) {
      source = fillDeclaration(
        source,
        projection.marker,
        projection.declaration,
        projection.value,
      );
    }
    if ("kind" in expected && expected.kind === "mutant") {
      const { default: mutation } = await import(
        pathToFileURL(join(root, file)).href
      );
      source = fillDeclaration(
        source,
        "const mutation = {};",
        "const mutation =",
        mutation,
      );
    }
    if (
      "allowPauseBeyondMargin" in expected &&
      expected.allowPauseBeyondMargin
    ) {
      source = fillDeclaration(
        source,
        "const allowPauseBeyondMargin = false;",
        "const allowPauseBeyondMargin =",
        true,
      );
    }
    if (recordingPath) {
      source = fillDeclaration(
        source,
        'const firstRecordingPath = "all" as RecordingPath;',
        "const firstRecordingPath: RecordingPath =",
        recordingPath,
      );
    }
    if ("kind" in expected && expected.kind === "coverage") {
      const modelImport = `../${expected.model}.tla.ts`;
      const getter = `${expected.model.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase())}Coverage`;
      const probe = readFileSync(join(root, file), "utf8");
      const imports = [
        `import { ${getter} } from "${modelImport}";`,
        `export * from "${modelImport}";`,
      ];
      if (imports.some((line) => !probe.includes(line))) {
        throw new Error(`Missing base model imports in ${file}`);
      }
      source += `\n${imports.reduce((body, line) => body.replace(line, ""), probe)}`;
    }
    writeFileSync(join(cwd, entryPath(file, recordingPath)), source);
  }
  return cases.payloads;
}

const parallelism = Math.min(4, availableParallelism());

function isolatedWorkers(expected: Expected) {
  if (
    "minimumStates" in expected &&
    (expected.isolated || !expected.singleWorker)
  )
    return expected.singleWorker ? 1 : parallelism;
  return undefined;
}

function priority([file, expected]: RunEntry) {
  if (isolatedWorkers(expected)) return 0;
  return /inbox|event-log|graph|handoff|unsent-text/.test(file) ? 1 : 2;
}

export function formalEntries(part?: string, trace?: string) {
  const entries = Object.entries<Expected>(checks).flatMap<RunEntry>(
    ([file, expected]) => {
      if (trace && file !== trace) return [];
      const runs: RunEntry[] = [[file, expected]];
      if ("recordingWitnesses" in expected && expected.recordingWitnesses) {
        for (const recordingPath of ["http", "post-connect"] as const) {
          runs.push([
            file,
            {
              ...expected,
              ...expected.recordingWitnesses[recordingPath],
              search: { model: "event-log", branch: "first-replay" },
            },
            recordingPath,
          ]);
        }
      }
      return runs;
    },
  );
  if (part === undefined) return entries;
  if (trace || !/^[123]$/.test(part))
    throw new Error(
      "FORMAL_PART must be 1, 2 or 3 and cannot be used with --trace",
    );
  return entries
    .sort((a, b) => priority(a) - priority(b))
    .filter((_, index) => index % 3 === Number(part) - 1);
}

async function main(args: string[]): Promise<number> {
  const started = performance.now();
  const trace =
    args[0] === "--trace" && args.length === 2 ? args[1] : undefined;
  if (args.length && (!trace || !Object.hasOwn(checks, trace))) {
    console.error("Usage: pnpm formal [--trace <formal/file.tla.ts>]");
    return 1;
  }
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = readdirSync(join(root, "formal"), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((file) => file.endsWith(".tla.ts"))
    .map((file) => `formal/${file}`);
  const missing = Object.keys(checks).filter((file) => !files.includes(file));
  const unexpected = files.filter((file) => !Object.hasOwn(checks, file));
  const witnessed = new Set(
    Object.values(checks).flatMap((check) =>
      "kind" in check && check.kind === "mutant" ? [check.invariant] : [],
    ),
  );
  const unwitnessed = Object.values(inventory).flatMap((entry) =>
    entry.invariants.filter((name) => !witnessed.has(name)),
  );
  if (missing.length || unexpected.length || unwitnessed.length) {
    for (const file of missing) console.error(`Missing model ${file}`);
    for (const file of unexpected) console.error(`Unexpected model ${file}`);
    for (const name of unwitnessed)
      console.error(`Missing witness for ${name}`);
    return 1;
  }

  const entries = formalEntries(process.env.FORMAL_PART, trace);
  const cwd = mkdtempSync(join(tmpdir(), "resolay-formal-"));
  let passed = 0;
  try {
    const payloads = await stageModels(root, cwd, entries);
    const execute = promisify(execFile);

    async function runFile(
      [file, expected, recordingPath]: RunEntry,
      workers: number,
    ) {
      const fileStarted = performance.now();
      let run: CheckerResult;
      try {
        const result = await execute(
          join(root, "node_modules", ".bin", "tla"),
          [
            entryPath(file, recordingPath),
            "-frame",
            "-noTE",
            "-strictThrows",
            "-workers",
            String(workers),
            "-seed",
            "128",
          ],
          {
            cwd,
            encoding: "utf8",
            killSignal: "SIGKILL",
            timeout: timeoutMs,
            maxBuffer: 8 * 1024 * 1024,
          },
        );
        run = {
          status: 0,
          output: [result.stdout, result.stderr].filter(Boolean).join("\n"),
        };
      } catch (cause) {
        const error = cause as Error & {
          code?: number | string;
          killed?: boolean;
          signal?: string;
          stdout?: string;
          stderr?: string;
        };
        run = {
          status: typeof error.code === "number" ? error.code : null,
          output: [error.stdout, error.stderr].filter(Boolean).join("\n"),
          error:
            typeof error.code === "number"
              ? undefined
              : error.killed && error.signal === "SIGKILL"
                ? Object.assign(error, { code: "ETIMEDOUT" })
                : (error as NodeJS.ErrnoException),
        };
      }
      const { output } = run;
      const { distinct, result, failure, actions } = classifyCheck(
        expected,
        run,
      );
      const seconds = (performance.now() - fileStarted) / 1000;
      const witness =
        "invariant" in expected && actions.length
          ? ` | ${actions.join(" → ")}`
          : "";
      const label = recordingPath ? `${file} [${recordingPath}]` : file;
      const line = `${label} | ${failure ? `FAIL (${failure})` : result} | ${distinct ?? "unknown"} distinct states | ${seconds.toFixed(2)} s${witness}`;
      let details = "";
      if (failure || trace) {
        details = output.trim();
        for (const label of ["actualPayloadId", "expectedPayloadId"]) {
          const index = [
            ...output.matchAll(new RegExp(`^.*\\b${label} = (\\d+)$`, "gm")),
          ].at(-1)?.[1];
          if (index !== undefined)
            details += `\n${label} ${JSON.stringify(payloads[Number(index)], null, 2)}`;
        }
      }
      console.log(line);
      if (details) console.error(details);
      if (!failure) passed += 1;
    }
    const singleWorker: RunEntry[] = [];
    for (const entry of entries) {
      const workers = isolatedWorkers(entry[1]);
      if (workers) {
        await runFile(entry, workers);
      } else {
        singleWorker.push(entry);
      }
    }
    const remaining = singleWorker.values();
    const batches = await Promise.allSettled(
      Array.from(
        { length: Math.min(parallelism, singleWorker.length) },
        async () => {
          for (const entry of remaining) await runFile(entry, 1);
        },
      ),
    );
    for (const batch of batches) {
      if (batch.status === "rejected") throw batch.reason;
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  const wallTime = ((performance.now() - started) / 1000).toFixed(2);
  console.log(
    `Total | ${passed}/${entries.length} checks passed | ${wallTime} s wall time`,
  );
  return passed === entries.length ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
