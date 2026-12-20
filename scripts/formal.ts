import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { domainCases } from "./formal-projections.ts";

type Inventory = { actions: readonly string[]; invariants: readonly string[] };
type Expected = { inventory: Inventory } & (
  | { minimumStates: number }
  | {
      model: keyof typeof inventory;
      status: number;
      invariant: string;
      trace: readonly string[];
    }
);

function mutant(
  model: keyof typeof inventory,
  invariant: string,
  trace: string[],
): Expected {
  return { model, inventory: inventory[model], status: 12, invariant, trace };
}
const inventory = {
  handoff: {
    actions: [
      "requestPatch",
      "lockPatchMembers",
      "lockTaskForPatch",
      "commitPatch",
      "beginDeparture",
      "commitDeparture",
    ],
    invariants: [
      "holderMatchesAssignment",
      "delegateDiffersFromAssignee",
      "departedDelegateCleared",
      "assignmentEventsMatchChanges",
      "handoffNoteRequiresChange",
      "patchResultMatchesRequest",
    ],
  },
  "event-log": {
    actions: [
      "beginWrite",
      "allocateSeq",
      "insertEvents",
      "commitWrite",
      "rollbackWrite",
      "beginPoll",
      "finishPoll",
      "beginFanOut",
      "commitFanOut",
      "rollbackFanOut",
      "startDeliverySearch",
      "claimDelivery",
      "sendDelivery",
      "receiveResponse",
      "expireClaim",
      "makeRetryDue",
      "recordDelivery",
    ],
    invariants: [
      "gaplessCommitOrder",
      "pollingReadsEachEligibleEventOnce",
      "noCommittedEventLost",
      "predecessorsMatchCommittedEvents",
      "staleOutcomePreservesCurrentClaim",
      "failedDeliveryReturnsToRetry",
      "acknowledgedDeliveryIsRecorded",
      "retryKeepsEventIdentity",
      "deliveredOnlyWithRetry",
    ],
  },
  graph: {
    actions: ["chooseGraph", "requestLink", "checkLink", "commitLink"],
    invariants: [
      "blockingGraphAcyclic",
      "parentGraphAcyclic",
      "linkRefusalsMatchGraph",
      "linkWritesMatchRequest",
      "topologicalOrderCoversTasks",
    ],
  },
  inbox: {
    actions: [
      "appendEvent",
      "beginNotificationFanOut",
      "commitNotificationFanOut",
      "viewInbox",
      "resolveNotificationId",
      "applyInboxChange",
      "expireSnoozes",
    ],
    invariants: [
      "newArrivalsStayUnread",
      "readAllLeavesSnoozedGroups",
      "readMatchesView",
      "snoozeMatchesView",
      "viewUsesNewestShown",
      "unreadCountMatchesRows",
      "newestNotificationPerTask",
      "snoozedGroupsFollowAwakeRows",
    ],
  },
} satisfies Record<string, Inventory>;

const checks: Record<string, Expected> = {
  "formal/handoff.tla.ts": {
    inventory: inventory.handoff,
    minimumStates: 5000,
  },
  "formal/event-log.tla.ts": {
    inventory: inventory["event-log"],
    minimumStates: 1000,
  },
  "formal/graph.tla.ts": { inventory: inventory.graph, minimumStates: 900 },
  "formal/inbox.tla.ts": { inventory: inventory.inbox, minimumStates: 3000 },
  "formal/mutants/handoff-keep-delegate.tla.ts": mutant(
    "handoff",
    "delegateDiffersFromAssignee",
    [
      "requestPatch",
      "lockPatchMembers",
      "lockTaskForPatch",
      "commitPatch",
      "commitPatch",
    ],
  ),
  "formal/mutants/handoff-wrong-holder.tla.ts": mutant(
    "handoff",
    "holderMatchesAssignment",
    ["requestPatch", "lockPatchMembers", "lockTaskForPatch", "commitPatch"],
  ),
  "formal/mutants/handoff-skip-departure.tla.ts": mutant(
    "handoff",
    "departedDelegateCleared",
    ["commitPatch", "commitDeparture"],
  ),
  "formal/mutants/handoff-drop-note.tla.ts": mutant(
    "handoff",
    "handoffNoteRequiresChange",
    ["requestPatch", "lockPatchMembers", "lockTaskForPatch", "commitPatch"],
  ),
  "formal/mutants/handoff-wrong-assignment.tla.ts": mutant(
    "handoff",
    "patchResultMatchesRequest",
    ["requestPatch", "lockPatchMembers", "lockTaskForPatch", "commitPatch"],
  ),
  "formal/mutants/handoff-drop-embedded-handoff.tla.ts": mutant(
    "handoff",
    "assignmentEventsMatchChanges",
    ["requestPatch", "lockPatchMembers", "lockTaskForPatch", "commitPatch"],
  ),
  "formal/mutants/handoff-wrong-deactivation-message.tla.ts": mutant(
    "handoff",
    "assignmentEventsMatchChanges",
    ["commitPatch", "commitDeparture"],
  ),
  "formal/mutants/event-log-no-head-lock.tla.ts": mutant(
    "event-log",
    "gaplessCommitOrder",
    ["allocateSeq", "allocateSeq", "insertEvents", "commitWrite"],
  ),
  "formal/mutants/event-log-poll-full-page-head.tla.ts": mutant(
    "event-log",
    "pollingReadsEachEligibleEventOnce",
    ["commitWrite", "beginPoll", "finishPoll"],
  ),
  "formal/mutants/event-log-drop-delivery.tla.ts": mutant(
    "event-log",
    "noCommittedEventLost",
    ["beginFanOut", "commitFanOut"],
  ),
  "formal/mutants/event-log-scan-predecessor.tla.ts": mutant(
    "event-log",
    "predecessorsMatchCommittedEvents",
    ["beginFanOut", "commitFanOut", "beginFanOut", "commitFanOut"],
  ),
  "formal/mutants/event-log-stale-record.tla.ts": mutant(
    "event-log",
    "staleOutcomePreservesCurrentClaim",
    [
      "startDeliverySearch",
      "beginFanOut",
      "commitFanOut",
      "claimDelivery",
      "sendDelivery",
      "expireClaim",
      "claimDelivery",
      "sendDelivery",
      "recordDelivery",
    ],
  ),
  "formal/mutants/event-log-no-receipt.tla.ts": mutant(
    "event-log",
    "acknowledgedDeliveryIsRecorded",
    [
      "startDeliverySearch",
      "beginFanOut",
      "commitFanOut",
      "claimDelivery",
      "sendDelivery",
      "receiveResponse",
      "recordDelivery",
    ],
  ),
  "formal/mutants/event-log-drop-observation.tla.ts": mutant(
    "event-log",
    "acknowledgedDeliveryIsRecorded",
    ["commitFanOut", "claimDelivery", "sendDelivery", "receiveResponse"],
  ),
  "formal/mutants/event-log-no-predecessor-header.tla.ts": mutant(
    "event-log",
    "predecessorsMatchCommittedEvents",
    ["commitFanOut", "commitFanOut", "claimDelivery", "sendDelivery"],
  ),
  "formal/mutants/event-log-failed-stays-claimed.tla.ts": mutant(
    "event-log",
    "failedDeliveryReturnsToRetry",
    [
      "startDeliverySearch",
      "beginFanOut",
      "commitFanOut",
      "claimDelivery",
      "sendDelivery",
      "receiveResponse",
      "recordDelivery",
    ],
  ),
  "formal/mutants/event-log-ignore-failure.tla.ts": mutant(
    "event-log",
    "failedDeliveryReturnsToRetry",
    [
      "startDeliverySearch",
      "beginFanOut",
      "commitFanOut",
      "claimDelivery",
      "sendDelivery",
      "receiveResponse",
      "recordDelivery",
    ],
  ),
  "formal/mutants/event-log-retry-changes-id.tla.ts": mutant(
    "event-log",
    "retryKeepsEventIdentity",
    [
      "startDeliverySearch",
      "claimDelivery",
      "sendDelivery",
      "receiveResponse",
      "recordDelivery",
      "makeRetryDue",
      "claimDelivery",
      "sendDelivery",
    ],
  ),
  "formal/mutants/event-log-send-twice.tla.ts": mutant(
    "event-log",
    "deliveredOnlyWithRetry",
    [
      "startDeliverySearch",
      "beginFanOut",
      "commitFanOut",
      "claimDelivery",
      "sendDelivery",
      "sendDelivery",
    ],
  ),
  "formal/mutants/graph-no-advisory-lock.tla.ts": mutant(
    "graph",
    "blockingGraphAcyclic",
    [
      "chooseGraph",
      "requestLink",
      "checkLink",
      "checkLink",
      "commitLink",
      "commitLink",
    ],
  ),
  "formal/mutants/graph-no-parent-lock.tla.ts": mutant(
    "graph",
    "parentGraphAcyclic",
    [
      "chooseGraph",
      "requestLink",
      "checkLink",
      "checkLink",
      "commitLink",
      "commitLink",
    ],
  ),
  "formal/mutants/graph-immediate-parent-only.tla.ts": mutant(
    "graph",
    "linkRefusalsMatchGraph",
    ["chooseGraph", "requestLink", "checkLink", "commitLink", "checkLink"],
  ),
  "formal/mutants/graph-wrong-parent.tla.ts": mutant(
    "graph",
    "linkWritesMatchRequest",
    ["chooseGraph", "requestLink", "checkLink", "commitLink"],
  ),
  "formal/mutants/graph-wrong-created.tla.ts": mutant(
    "graph",
    "linkWritesMatchRequest",
    ["chooseGraph", "requestLink", "checkLink", "commitLink"],
  ),
  "formal/mutants/graph-omit-task-from-order.tla.ts": mutant(
    "graph",
    "topologicalOrderCoversTasks",
    ["chooseGraph", "requestLink", "checkLink", "commitLink"],
  ),
  "formal/mutants/inbox-unbounded-read.tla.ts": mutant(
    "inbox",
    "newArrivalsStayUnread",
    [
      "commitNotificationFanOut",
      "viewInbox",
      "commitNotificationFanOut",
      "applyInboxChange",
    ],
  ),
  "formal/mutants/inbox-latest-lookup.tla.ts": mutant(
    "inbox",
    "newArrivalsStayUnread",
    [
      "commitNotificationFanOut",
      "viewInbox",
      "commitNotificationFanOut",
      "resolveNotificationId",
      "applyInboxChange",
    ],
  ),
  "formal/mutants/inbox-no-op-read.tla.ts": mutant("inbox", "readMatchesView", [
    "commitNotificationFanOut",
    "viewInbox",
    "resolveNotificationId",
    "applyInboxChange",
  ]),
  "formal/mutants/inbox-unbounded-snooze.tla.ts": mutant(
    "inbox",
    "snoozeMatchesView",
    [
      "commitNotificationFanOut",
      "viewInbox",
      "commitNotificationFanOut",
      "applyInboxChange",
    ],
  ),
  "formal/mutants/inbox-oldest-view.tla.ts": mutant(
    "inbox",
    "viewUsesNewestShown",
    ["commitNotificationFanOut", "viewInbox"],
  ),
  "formal/mutants/inbox-read-hidden.tla.ts": mutant(
    "inbox",
    "readAllLeavesSnoozedGroups",
    [
      "commitNotificationFanOut",
      "viewInbox",
      "resolveNotificationId",
      "applyInboxChange",
      "viewInbox",
      "resolveNotificationId",
      "applyInboxChange",
    ],
  ),
  "formal/mutants/inbox-omit-badge.tla.ts": mutant(
    "inbox",
    "unreadCountMatchesRows",
    ["beginNotificationFanOut", "commitNotificationFanOut"],
  ),
  "formal/mutants/inbox-oldest-group.tla.ts": mutant(
    "inbox",
    "newestNotificationPerTask",
    ["beginNotificationFanOut", "commitNotificationFanOut"],
  ),
  "formal/mutants/inbox-show-hidden.tla.ts": mutant(
    "inbox",
    "snoozedGroupsFollowAwakeRows",
    [
      "commitNotificationFanOut",
      "viewInbox",
      "resolveNotificationId",
      "applyInboxChange",
    ],
  ),
};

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
  const actions = [
    ...output.matchAll(/^State \d+: <([A-Za-z_]\w*)(?=\(| line |>|\s)/gm),
  ]
    .map((match) => match[1])
    .filter((name) => name !== "Initial");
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
    let matched = 0;
    for (const action of actions) {
      if (expected.trace[matched] === action) matched += 1;
    }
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
      matched !== expected.trace.length
    ) {
      failure = `expected a nontrivial trace containing ${expected.trace.join(" → ")}`;
    } else {
      result = `REJECTED (exit ${run.status}, ${expected.invariant})`;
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
  return { distinct, result, failure, actions };
}

function entryPath(file: string): string {
  return `formal/${basename(file)}`;
}

function fillDeclaration(
  source: string,
  marker: string,
  declaration: string,
  value: object,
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
  entries: [string, Expected][],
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
  for (const [file, expected] of entries) {
    const base = "model" in expected ? `formal/${expected.model}.tla.ts` : file;
    let source = readFileSync(join(root, base), "utf8");
    const projection = projections[base as keyof typeof projections];
    if (projection) {
      source = fillDeclaration(
        source,
        projection.marker,
        projection.declaration,
        projection.value,
      );
    }
    if ("model" in expected) {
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
    writeFileSync(join(cwd, entryPath(file)), source);
  }
  return cases.payloads;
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
      "invariant" in check ? [check.invariant] : [],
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

  const entries = Object.entries(checks).filter(
    ([file]) => !trace || file === trace,
  );
  const cwd = mkdtempSync(join(tmpdir(), "resolay-formal-"));
  let passed = 0;
  try {
    const payloads = await stageModels(root, cwd, entries);
    for (const [file, expected] of entries) {
      const fileStarted = performance.now();
      const run = spawnSync(
        join(root, "node_modules", ".bin", "tla"),
        [entryPath(file), "-frame", "-noTE", "-strictThrows", "-workers", "4"],
        {
          cwd,
          encoding: "utf8",
          killSignal: "SIGKILL",
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      const output = [run.stdout, run.stderr].filter(Boolean).join("\n");
      const { distinct, result, failure, actions } = classifyCheck(expected, {
        status: run.status,
        output,
        error: run.error,
      });
      const seconds = (performance.now() - fileStarted) / 1000;
      const witness =
        "invariant" in expected && actions.length
          ? ` | ${actions.join(" → ")}`
          : "";
      console.log(
        `${file} | ${failure ? `FAIL (${failure})` : result} | ${distinct ?? "unknown"} distinct states | ${seconds.toFixed(2)} s${witness}`,
      );
      if (failure || trace) {
        console.error(output.trim());
        for (const label of ["actualPayloadId", "expectedPayloadId"]) {
          const index = [
            ...output.matchAll(new RegExp(`^.*\\b${label} = (\\d+)$`, "gm")),
          ].at(-1)?.[1];
          if (index !== undefined)
            console.error(
              label,
              JSON.stringify(payloads[Number(index)], null, 2),
            );
        }
      }
      if (!failure) passed += 1;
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
