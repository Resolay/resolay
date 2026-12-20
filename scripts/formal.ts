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
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type {
  ActorId,
  CommentId,
  DependencyId,
  Handle,
  ProjectId,
  StatusId,
  Task,
  TaskChangeId,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import type {
  TaskContext,
  TaskPatch,
  TaskWrite,
} from "../apps/server/src/domain/tasks.ts";
import type { Actor, Operation, PatchCase } from "../formal/handoff.tla.ts";

type Expected =
  | { minimumStates: number }
  | { status: number; invariant: string };

const checks = {
  "formal/handoff.tla.ts": { minimumStates: 5000 },
  "formal/event-log.tla.ts": { minimumStates: 1000 },
  "formal/graph.tla.ts": { minimumStates: 900 },
  "formal/inbox.tla.ts": { minimumStates: 3000 },
  "formal/mutants/handoff-keep-delegate.tla.ts": {
    status: 12,
    invariant: "delegateDiffersFromAssignee",
  },
  "formal/mutants/event-log-no-head-lock.tla.ts": {
    status: 12,
    invariant: "gaplessCommitOrder",
  },
  "formal/mutants/graph-no-advisory-lock.tla.ts": {
    status: 12,
    invariant: "blockingGraphAcyclic",
  },
  "formal/mutants/inbox-unbounded-read.tla.ts": {
    status: 12,
    invariant: "newArrivalsStayUnread",
  },
} satisfies Record<string, Expected>;

type CheckerResult = {
  status: number | null;
  output: string;
  error?: NodeJS.ErrnoException | undefined;
};

const timeoutMs = 180_000;
const stateLine =
  /^([\d,]+) states generated, ([\d,]+) distinct states found, ([\d,]+) states left on queue\.$/m;
const skippedOrUnsupported =
  /^(?:\s*(?:warning\b|tla-ts\b)|.*\b(?:skipped|skipping|unsupported)\b)/im;

function stateCount(count: string | undefined): number | null {
  return count === undefined ? null : Number(count.replaceAll(",", ""));
}

export function classifyCheck(expected: Expected, run: CheckerResult) {
  const output = stripVTControlCharacters(run.output);
  const states = stateLine.exec(output);
  const distinct = stateCount(states?.[2]);
  let failure: string | undefined;
  let result = "PASS";
  if (run.error?.code === "ETIMEDOUT") {
    failure = "timed out";
  } else if (run.error) {
    failure = run.error.message;
  } else if (skippedOrUnsupported.test(output)) {
    failure = "checker reported an export or support issue";
  } else if ("invariant" in expected) {
    const violation = `Error: Invariant ${expected.invariant} is violated.`;
    if (
      run.status !== expected.status ||
      !output.split(/\r?\n/).includes(violation)
    ) {
      failure = `expected exit ${expected.status} and ${expected.invariant}, got exit ${run.status}`;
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
  return { distinct, result, failure };
}

const actorIds = [
  null,
  "00000000-0000-7000-8000-000000000011" as ActorId,
  "00000000-0000-7000-8000-000000000012" as ActorId,
] as const;
const human = { id: actorIds[1], kind: "human" } as const;
const system = {
  id: "00000000-0000-7000-8000-000000000013" as ActorId,
  kind: "system",
} as const;
const projectId = "00000000-0000-7000-8000-000000000014" as ProjectId;

function actorNumber(id: ActorId | null): Actor {
  if (id === null) return 0;
  if (id === actorIds[1]) return 1;
  if (id === actorIds[2]) return 2;
  throw new Error(`Unexpected actor ${id}`);
}

async function domainCases() {
  const hook = registerHooks({
    resolve(specifier, context, resolve) {
      if (specifier !== "@resolay/schema") return resolve(specifier, context);
      return resolve(specifier, {
        ...context,
        conditions: [...context.conditions, "@resolay/source"],
      });
    },
  });
  try {
    const [
      { applyTaskPatch, departurePatch, noGraph },
      { addDependency },
      { tasks },
      { targets },
    ] = await Promise.all([
      import("../apps/server/src/domain/tasks.ts"),
      import("../apps/server/src/domain/dependencies.ts"),
      import("../formal/graph.tla.ts"),
      import("../formal/handoff.tla.ts"),
    ]);

    const context: TaskContext = {
      statuses: [
        {
          id: "00000000-0000-7000-8000-000000000015" as StatusId,
          projectId,
          name: "Backlog",
          type: "backlog",
        },
      ],
      labels: new Map(),
      actors: new Map([
        [
          actorIds[1],
          { ...human, handle: "ada" as Handle, displayName: "Ada" },
        ],
        [
          actorIds[2],
          {
            id: actorIds[2],
            kind: "human",
            handle: "bob" as Handle,
            displayName: "Bob",
          },
        ],
      ]),
      handoffMentions: [],
      newDescriptionMentions: [],
      graph: noGraph,
      at: "2026-01-01T00:00:00.000Z",
      ids: {
        change: "00000000-0000-7000-8000-000000000016" as TaskChangeId,
        comment: "00000000-0000-7000-8000-000000000017" as CommentId,
      },
    };
    const createTask = (id: TaskId, number: number) => {
      const write = applyTaskPatch(
        {
          kind: "create",
          seed: {
            id,
            projectId,
            creatorId: human.id,
            number,
            identifier: `MODEL-${number}` as TaskIdentifier,
          },
        },
        { title: "Model task" },
        human,
        new Set(),
        context,
      );
      if ("problem" in write) throw new Error(write.problem);
      return write.task;
    };
    const alpha = createTask(tasks.alpha, 1);
    const beta = createTask(tasks.beta, 2);

    const patches: Record<Operation, TaskPatch> = {
      "assign-ada": { assigneeId: actorIds[1] },
      "assign-bob": { assigneeId: actorIds[2] },
      "clear-assignee": { assigneeId: null },
      "delegate-ada": { delegateId: actorIds[1] },
      "delegate-bob": { delegateId: actorIds[2] },
      "clear-delegate": { delegateId: null },
      "hand-back": { delegateId: null, handoffNote: "Back to you." },
      left: departurePatch("left", "bob"),
      deactivated: departurePatch("deactivated", "bob"),
    };
    const taskWrites: Record<string, PatchCase> = {};
    for (const assignee of [0, 1, 2] as const) {
      for (const delegate of [0, 1, 2] as const) {
        for (const operation of Object.keys(patches) as Operation[]) {
          const patch = patches[operation];
          const departure = operation === "left" || operation === "deactivated";
          const target = departure ? 0 : targets[operation];
          for (const member of new Set<Actor>([0, target])) {
            const task = {
              ...alpha,
              assigneeId: actorIds[assignee],
              delegateId: actorIds[delegate],
              holderId: actorIds[delegate] ?? actorIds[assignee],
            };
            const write = applyTaskPatch(
              { kind: "update", task },
              patch,
              departure ? system : human,
              new Set(member ? [actorIds[member]] : []),
              context,
            );
            const key = `${assignee}/${delegate}/${operation}/${member}`;
            taskWrites[key] =
              "problem" in write
                ? { problem: write.problem }
                : projectWrite(task, patch, write);
          }
        }
      }
    }
    const draft = {
      id: "00000000-0000-7000-8000-000000000018" as DependencyId,
      at: context.at,
    };
    const existing = {
      id: draft.id,
      blockerId: alpha.id,
      blockedId: beta.id,
      createdById: human.id,
      createdAt: draft.at,
    };
    const blocker = { ...alpha, statusType: "backlog" } as const;
    const self = { task: alpha, statusType: "backlog", blockers: [] } as const;
    const other = { task: beta, statusType: "backlog", blockers: [] } as const;
    const cycle = [alpha.identifier, beta.identifier, alpha.identifier];
    const parentAllows = (parentId: TaskId | null, parentLine: TaskId[]) =>
      !(
        "problem" in
        applyTaskPatch(
          { kind: "update", task: { ...alpha, parentId: beta.id } },
          { parentId },
          human,
          new Set(),
          { ...context, graph: { ...noGraph, parentLine } },
        )
      );
    return {
      taskWrites,
      graph: {
        dependency: {
          self: !(
            "problem" in addDependency(blocker, self, null, null, draft, human)
          ),
          existing: !(
            "problem" in
            addDependency(blocker, other, existing, null, draft, human)
          ),
          cycle: !(
            "problem" in
            addDependency(blocker, other, null, cycle, draft, human)
          ),
          new: !(
            "problem" in addDependency(blocker, other, null, null, draft, human)
          ),
        },
        parent: {
          clear: parentAllows(null, []),
          cycle: parentAllows(beta.id, [beta.id, alpha.id]),
          new: parentAllows(tasks.gamma, [tasks.gamma]),
        },
      },
    };
  } finally {
    hook.deregister();
  }
}

function projectWrite(
  before: Task,
  patch: TaskPatch,
  write: TaskWrite,
): PatchCase {
  const { task, change, handoff, events } = write;
  const assignmentReferencesMatch = events.every((event) => {
    if (event.type === "task.assigned") {
      return (
        (event.data.assignee.previous?.id ?? null) === before.assigneeId &&
        (event.data.assignee.current?.id ?? null) === task.assigneeId &&
        (event.data.delegate?.id ?? null) === task.delegateId
      );
    }
    if (event.type === "task.delegated") {
      return (
        (event.data.delegate.previous?.id ?? null) === before.delegateId &&
        (event.data.delegate.current?.id ?? null) === task.delegateId &&
        (event.data.assignee?.id ?? null) === task.assigneeId
      );
    }
    return true;
  });
  return {
    assignment: {
      assignee: actorNumber(task.assigneeId),
      delegate: actorNumber(task.delegateId),
      holder: actorNumber(task.holderId),
    },
    relay: change?.relay ?? false,
    events: events.map((event) => event.type),
    assignmentReferencesMatch,
    hasNote: handoff !== null,
    noteMatches:
      handoff !== null &&
      handoff.body === patch.handoffNote &&
      handoff.changeId === change?.id &&
      events.some(
        (event) =>
          event.type === "comment.created" &&
          event.data.object.id === handoff.id &&
          event.data.object.type === "handoff" &&
          event.data.object.body === handoff.body,
      ),
  };
}

async function stageModels(
  root: string,
  cwd: string,
  files: string[],
): Promise<void> {
  const cases = await domainCases();
  const projections = {
    "formal/handoff.tla.ts": {
      declaration: "const taskWrites: Record<string, PatchCase> =",
      placeholder: "{}",
      value: cases.taskWrites,
    },
    "formal/graph.tla.ts": {
      declaration: "const realDecisions: Decisions | null =",
      placeholder: "null",
      value: cases.graph,
    },
  } as const;
  mkdirSync(join(cwd, "formal", "mutants"), { recursive: true });
  symlinkSync(join(root, "apps"), join(cwd, "apps"), "dir");
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  for (const file of files) {
    let source = readFileSync(join(root, file), "utf8");
    const projection = projections[file as keyof typeof projections];
    if (projection) {
      const marker = `${projection.declaration} ${projection.placeholder};`;
      if (source.split(marker).length !== 2)
        throw new Error(`Missing case declaration in ${file}`);
      source = source.replace(
        marker,
        `${projection.declaration} ${JSON.stringify(projection.value)};`,
      );
    }
    writeFileSync(join(cwd, file), source);
  }
}

async function main(): Promise<number> {
  const started = performance.now();
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = readdirSync(join(root, "formal"), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((file) => file.endsWith(".tla.ts"))
    .map((file) => `formal/${file}`);
  const entries = Object.entries(checks);
  const missing = entries
    .map(([file]) => file)
    .filter((file) => !files.includes(file));
  const unexpected = files.filter((file) => !Object.hasOwn(checks, file));
  if (missing.length || unexpected.length) {
    for (const file of missing) console.error(`Missing model ${file}`);
    for (const file of unexpected) console.error(`Unexpected model ${file}`);
    return 1;
  }

  const cwd = mkdtempSync(join(tmpdir(), "resolay-formal-"));
  let passed = 0;
  try {
    await stageModels(root, cwd, files);
    for (const [file, expected] of entries) {
      const fileStarted = performance.now();
      const run = spawnSync(
        join(root, "node_modules", ".bin", "tla"),
        [file, "-noTE", "-strictThrows"],
        {
          cwd,
          encoding: "utf8",
          killSignal: "SIGKILL",
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      const output = [run.stdout, run.stderr].filter(Boolean).join("\n");
      const { distinct, result, failure } = classifyCheck(expected, {
        status: run.status,
        output,
        error: run.error,
      });
      const seconds = (performance.now() - fileStarted) / 1000;
      console.log(
        `${file} | ${failure ? `FAIL (${failure})` : result} | ${distinct ?? "unknown"} distinct states | ${seconds.toFixed(2)} s`,
      );
      if (failure) console.error(output.trim());
      else passed += 1;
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

if (import.meta.main) process.exitCode = await main();
