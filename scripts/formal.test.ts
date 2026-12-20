import { describe, expect, test } from "vitest";
import { classifyCheck } from "./formal.ts";

const inventory = {
  actions: ["beginWrite", "allocateSeq", "commitWrite"],
  invariants: ["gaplessCommitOrder", "noCommittedEventLost"],
};
const model = { inventory, minimumStates: 100 };
const mutant = {
  inventory,
  model: "event-log" as const,
  status: 12,
  invariant: "gaplessCommitOrder",
  trace: ["allocateSeq", "commitWrite"],
};

const frame = [
  "---- MODULE Frame ----",
  "VARIABLES phase",
  "Init == TRUE",
  "Next ==",
  "  \\/ beginWrite",
  "  \\/ \\E writer \\in ({0, 1}) : allocateSeq(writer)",
  "  \\/ commitWrite",
  "Spec ==",
  "  /\\ Init",
  "  /\\ [][Next]_vars",
  "gaplessCommitOrder == TRUE",
  "noCommittedEventLost == TRUE",
  "====",
  "SPECIFICATION Spec",
  "INVARIANTS",
  "  gaplessCommitOrder",
  "  noCommittedEventLost",
  "TLC2 Version 0.0.22 (rev: tla-ts)",
].join("\n");

function completed(distinct: number, queued = 0): string {
  return [
    frame,
    "Model checking completed. No error has been found.",
    `900 states generated, ${distinct} distinct states found, ${queued} states left on queue.`,
  ].join("\n");
}

const violation = [
  frame,
  "Error: Invariant gaplessCommitOrder is violated.",
  "Error: The behavior up to this point is:",
  "State 1: <Initial predicate>",
  "phase = 0",
  "State 2: <allocateSeq(1) line 707, col 18 to line 707, col 63 of module ProgramCode>",
  "phase = 1",
  "State 3: <beginWrite line 708, col 18 to line 708, col 63 of module ProgramCode>",
  "phase = 1",
  "State 4: <commitWrite line 710, col 18 to line 710, col 63 of module ProgramCode>",
  "phase = 2",
  "7 states generated, 6 distinct states found, 2 states left on queue.",
].join("\n");

describe("formal checker output", () => {
  test("accepts a completed search with the full checker inventory", () => {
    expect(
      classifyCheck(model, { status: 0, output: completed(100) }),
    ).toMatchObject({
      failure: undefined,
      distinct: 100,
      result: "PASS",
    });
  });

  test.each([
    "tla-ts prepares JS.tla for this Node's realm",
    "tla-ts prepares JS.tla for this Node's realm on Node 26.12.1, which takes several seconds; the prebuilt runtime holds another realm",
  ])("accepts the runtime preparation message %s", (diagnostic) => {
    expect(
      classifyCheck(model, {
        status: 0,
        output: `${diagnostic}\n${completed(100)}`,
      }).failure,
    ).toBeUndefined();
  });

  test.each([
    "tla-ts calls no allocateSeq: unsupported parameter",
    "tla-ts checks 3 of the 4 functions that event-log.tla.ts exports",
    "Warning: unsupported operation",
    "tla-ts prepares JS.tla for this Node's realm but skipped an export",
  ])("rejects a completed search that reports %s", (diagnostic) => {
    expect(
      classifyCheck(model, {
        status: 0,
        output: `${diagnostic}\n${completed(100)}`,
      }).failure,
    ).toBe("checker reported an export or support issue");
  });

  test.each([
    ["missing action", "  \\/ commitWrite\n", "", "actions"],
    ["renamed action", "commitWrite", "publishWrite", "actions"],
    [
      "extra action",
      "  \\/ commitWrite",
      "  \\/ commitWrite\n  \\/ unexpected",
      "actions",
    ],
    ["missing invariant", "  noCommittedEventLost\n", "", "invariants"],
    ["renamed invariant", "  noCommittedEventLost", "  other", "invariants"],
    [
      "extra invariant",
      "  noCommittedEventLost",
      "  noCommittedEventLost\n  other",
      "invariants",
    ],
    [
      "reclassified invariant",
      "  \\/ commitWrite",
      "  \\/ commitWrite\n  \\/ noCommittedEventLost",
      "actions",
    ],
    [
      "reclassified action",
      "  gaplessCommitOrder\n",
      "  gaplessCommitOrder\n  commitWrite\n",
      "invariants",
    ],
  ])("rejects a checker frame with a %s", (_, from, to, category) => {
    expect(
      classifyCheck(model, {
        status: 0,
        output: completed(100).replace(from, to),
      }).failure,
    ).toContain(`checker ${category} differ`);
  });

  test("rejects an absent frame", () => {
    expect(
      classifyCheck(model, {
        status: 0,
        output: completed(100).replace(frame, ""),
      }).failure,
    ).toBe("checker frame is missing or unreadable");
  });

  test.each([0, 99])("rejects a search with %s distinct states", (distinct) => {
    expect(
      classifyCheck(model, { status: 0, output: completed(distinct) }).failure,
    ).toBeDefined();
  });

  test("rejects a search that leaves states on its queue", () => {
    expect(
      classifyCheck(model, { status: 0, output: completed(100, 1) }).failure,
    ).toBeDefined();
  });

  test("rejects a timeout even with passing output", () => {
    const error = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    expect(
      classifyCheck(model, { status: null, output: completed(100), error })
        .failure,
    ).toBe("timed out");
  });

  test("accepts the ordered witness even with actions between required steps", () => {
    expect(
      classifyCheck(mutant, { status: 12, output: violation }),
    ).toMatchObject({
      failure: undefined,
      distinct: 6,
      actions: ["allocateSeq", "beginWrite", "commitWrite"],
      result: "REJECTED (exit 12, gaplessCommitOrder)",
    });
  });

  test("requires the exact exit status", () => {
    expect(
      classifyCheck(mutant, { status: 14, output: violation }).failure,
    ).toBeDefined();
  });

  test.each([
    violation.replace("Invariant gaplessCommitOrder", "Invariant other"),
    violation.replace(
      "Error: The behavior",
      "Error: Invariant other is violated by the initial state:\nError: The behavior",
    ),
    violation.replace(
      "Error: The behavior",
      "Error: Invariant other is violated.\nError: The behavior",
    ),
    violation.replace(
      "Error: The behavior",
      "Error: Invariant gaplessCommitOrder is violated.\nError: The behavior",
    ),
    violation.replace(/^State [^\n]+\n/gm, ""),
    violation.replace(/^State [23]:[^\n]+\n/gm, ""),
    violation.replace(/^7 states generated[^\n]+/m, ""),
    violation
      .replace("State 2: <allocateSeq", "State 2: <commitWrite")
      .replace("State 4: <commitWrite", "State 4: <allocateSeq"),
  ])("rejects an incomplete or incorrect witness %#", (output) => {
    expect(classifyCheck(mutant, { status: 12, output }).failure).toBeDefined();
  });
});
