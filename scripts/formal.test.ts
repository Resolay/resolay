import { describe, expect, test } from "vitest";
import { classifyCheck, formalEntries } from "./formal.ts";
import { checks, type Expected } from "./formal-checks.ts";
import { valueIs } from "./formal-witness.ts";

test("the three formal parts run every search and recording witness once", () => {
  const all = formalEntries();
  const parts = ["1", "2", "3"].map((part) => formalEntries(part));
  const key = ([file, , path]: (typeof all)[number]) => file + (path ?? "");
  const ordered = (entries: typeof all) =>
    entries.toSorted((a, b) => key(a).localeCompare(key(b)));
  expect(ordered(parts.flat())).toEqual(ordered(all));
  for (const part of parts) expect(part.length).toBeGreaterThan(0);
});

test("an invalid formal part or a trace with a part fails", () => {
  for (const part of ["", "0", "4", "1/3"])
    expect(() => formalEntries(part)).toThrow("FORMAL_PART");
  expect(() => formalEntries("1", "formal/graph.tla.ts")).toThrow(
    "FORMAL_PART",
  );
});

const inventory = {
  actions: ["beginWrite", "allocateSeq", "commitWrite"],
  invariants: ["gaplessCommitOrder", "noCommittedEventLost"],
};
const model = { inventory, minimumStates: 100 };
const mutant: Expected = {
  kind: "mutant",
  inventory,
  model: "event-log" as const,
  status: 12,
  invariant: "gaplessCommitOrder",
  trace: ["allocateSeq(1)", "commitWrite"],
  evidence: [valueIs("phase", 2)],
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

  test("rejects an export reclassified as an assumption", () => {
    expect(
      classifyCheck(model, {
        status: 0,
        output: completed(100).replace("====", "ASSUME unexpected\n===="),
      }).failure,
    ).toBe("checker frame contains unexpected assumptions");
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
      actions: ["allocateSeq(1)", "beginWrite", "commitWrite"],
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
    violation.replace("allocateSeq(1)", "allocateSeq(0)"),
    violation.replace("phase = 2", "phase = 1"),
    violation
      .replace("State 2: <allocateSeq", "State 2: <commitWrite")
      .replace("State 4: <commitWrite", "State 4: <allocateSeq"),
  ])("rejects an incomplete or incorrect witness %#", (output) => {
    expect(classifyCheck(mutant, { status: 12, output }).failure).toBeDefined();
  });
});

function fixture(
  expected: Expected,
  actions: string[],
  before: string[],
  final: string[],
): string {
  if (!("invariant" in expected)) throw new Error("Missing fixture invariant");
  return [
    "---- MODULE Frame ----",
    "Init == TRUE",
    "Next ==",
    ...expected.inventory.actions.map((name) => `  \\/ ${name}`),
    "Spec == Init",
    "====",
    "SPECIFICATION Spec",
    "INVARIANTS",
    ...expected.inventory.invariants.map((name) => `  ${name}`),
    "TLC2 Version 0.0.22 (rev: tla-ts)",
    `Error: Invariant ${expected.invariant} is violated.`,
    "State 1: <Initial predicate>",
    ...actions.flatMap((action, index) => [
      `State ${index + 2}: <${action} line 12, col 12 to line 12, col 14 of module ProgramCode>`,
      ...(index === actions.length - 2 ? before : []),
      ...(index === actions.length - 1 ? final : []),
    ]),
    "100 states generated, 50 distinct states found, 20 states left on queue.",
  ].join("\n");
}

describe("formal witness arguments and state", () => {
  const bulk = checks["formal/mutants/inbox-unbounded-read.tla.ts"];
  const single = checks["formal/mutants/inbox-latest-lookup.tla.ts"];
  const inboxWitness = (
    change: "read" | "read-all",
    named: number,
    read = "TRUE",
  ) =>
    fixture(
      change === "read" ? single : bulk,
      [
        "commitNotificationFanOut",
        `viewInbox("alpha","${change}",false)`,
        "commitNotificationFanOut",
        "resolveNotificationId",
        "applyInboxChange",
      ],
      [
        `/\\ request = [viewed |-> 1, task |-> ${change === "read" ? '"alpha"' : "Null"}, named |-> [seq |-> ${named}]]`,
      ],
      [
        '/\\ rows = << [seq |-> 1, task |-> "alpha", read |-> TRUE],',
        `   [seq |-> 2, task |-> "alpha", read |-> ${read}] >>`,
      ],
    );

  test("rejects swapped inbox read witnesses", () => {
    const bulkOutput = inboxWitness("read-all", 1);
    const singleOutput = inboxWitness("read", 2);
    expect(
      classifyCheck(bulk, { status: 12, output: bulkOutput }).failure,
    ).toBeUndefined();
    expect(
      classifyCheck(single, { status: 12, output: singleOutput }).failure,
    ).toBeUndefined();
    expect(
      classifyCheck(bulk, { status: 12, output: singleOutput }).failure,
    ).toContain("trace");
    expect(
      classifyCheck(single, { status: 12, output: bulkOutput }).failure,
    ).toContain("trace");
  });

  test("parses TLC boolean arguments without changing quoted strings", () => {
    const output = inboxWitness("read", 2).replace(
      ',"read",false)',
      ',"read",FALSE)',
    );
    expect(
      classifyCheck(single, { status: 12, output }).failure,
    ).toBeUndefined();
  });

  test("checks inbox changes in the final state and the preceding lookup", () => {
    expect(
      classifyCheck(single, {
        status: 12,
        output: inboxWitness("read", 2, "FALSE"),
      }).failure,
    ).toContain("witness did not show");
    expect(
      classifyCheck(single, { status: 12, output: inboxWitness("read", 1) })
        .failure,
    ).toContain("witness did not show");
  });

  test("rejects ignore-failure retargeted to an unacknowledged response", () => {
    const mutant = checks["formal/mutants/event-log-ignore-failure.tla.ts"];
    const expected = { ...mutant, ...mutant.recordingWitnesses.http };
    const output = fixture(
      expected,
      [
        "startDeliverySearch(3)",
        "claimDelivery(0)",
        "beginRenewal(0)",
        "renewDelivery(0,false)",
        "checkBeforeSetup(0)",
        "checkSendBudget(0,false)",
        "sendDelivery(0)",
        'receiveResponse(0,"failed")',
        "recordDelivery(0)",
      ],
      [],
      [
        '/\\ deliveries = <<[seq |-> 3, state |-> "pending", nextAttemptAt |-> 5, attempt |-> 0]>>',
        "/\\ deliverySearch = 3",
        '/\\ claims = <<[token |-> 5, outcome |-> "failed"], Null>>',
      ],
    );
    expect(
      classifyCheck(expected, { status: 12, output }).failure,
    ).toBeUndefined();
    expect(
      classifyCheck(expected, {
        status: 12,
        output: output.replaceAll('"failed"', '"unacknowledged"'),
      }).failure,
    ).toContain("trace");
    expect(
      classifyCheck(expected, {
        status: 12,
        output: output.replace("attempt |-> 0", "attempt |-> 1"),
      }).failure,
    ).toContain("witness did not show");
  });

  test("requires sent to be present in refusal evidence", () => {
    const mutant = checks["formal/mutants/event-log-ignore-failure.tla.ts"];
    const expected = {
      ...mutant,
      ...mutant.recordingWitnesses["post-connect"],
    };
    const output = fixture(
      expected,
      [
        "startDeliverySearch(3)",
        "claimDelivery(0)",
        "beginRenewal(0)",
        "renewDelivery(0,false)",
        "checkBeforeSetup(0)",
        "checkSendBudget(0,true)",
        "destroyUnwrittenRequest(0)",
        "handleSendRefusal(0)",
        "recordDelivery(0)",
      ],
      [],
      [
        '/\\ deliveries = <<[seq |-> 3, state |-> "pending", nextAttemptAt |-> 5, attempt |-> 0]>>',
        '/\\ claims = <<[phase |-> "recorded", outcome |-> "failed", token |-> 5, setupStarted |-> TRUE], Null>>',
        "/\\ deliverySearch = 3",
      ],
    );
    expect(classifyCheck(expected, { status: 12, output }).failure).toBe(
      "witness did not show the refusal wrote no request",
    );
  });

  test.each([
    ["failed-stays-claimed", 1, /(?:nextAttemptAt|token) \|-> 5, /g],
    ["ignore-failure", 0, /(?:nextAttemptAt|token) \|-> 5, /g],
    ["ignore-failure", 0, /(?<=(nextAttemptAt|token) \|-> )5/g, "Null"],
    ["stale-record", 1, /^.*deliverySearch = 3\n|seq \|-> \d, /gm],
    ["stale-record", 1, /, attempt \|-> \d/g],
    ["retry-changes-id", 1, /id \|-> "event-3", (?=attempt)/g],
  ] as const)(
    "requires the compared fields in %s %#",
    (name, attempt, fields, value: string = "") => {
      const mutant = checks[`formal/mutants/event-log-${name}.tla.ts`];
      const expected = { ...mutant, ...mutant.recordingWitnesses.http };
      const row = (value: number) =>
        `/\\ deliveries = <<[seq |-> 3, state |-> "pending", nextAttemptAt |-> 5, attempt |-> ${value}]>>`;
      const output = fixture(
        expected,
        expected.trace.map((call) =>
          call.replace("(*)", "(3)").replace("*", "0"),
        ),
        [row(0), "/\\ deliverySearch = 3"],
        [
          row(attempt),
          "/\\ deliverySearch = 3",
          "/\\ staleRecord = [worker |-> 0, owner |-> 1]",
          '/\\ claims = <<[token |-> 5, outcome |-> "failed"], Null>>',
          '/\\ eventRows = <<[seq |-> 1, id |-> "event-1"], [seq |-> 3, id |-> "event-3"]>>',
          '/\\ sent = <<[worker |-> 0, seq |-> 3, id |-> "event-3", attempt |-> 1], [worker |-> 1, seq |-> 1, id |-> "event-1", attempt |-> 2]>>',
        ],
      );
      expect(
        classifyCheck(expected, { status: 12, output }).failure,
      ).toBeUndefined();
      expect(
        classifyCheck(expected, {
          status: 12,
          output: output.replace(fields, value),
        }).failure,
      ).toContain("witness did not show");
    },
  );

  test("requires expiry after renewal begins in the refused-renewal witness", () => {
    const expected = checks["formal/coverage/event-log-renewal-refused.tla.ts"];
    const witness = (renewal: string[]) =>
      fixture(
        expected,
        [
          "startDeliverySearch(1)",
          "claimDelivery(0)",
          ...renewal,
          "renewDelivery(0,false)",
        ],
        [],
        [
          '/\\ claims = <<[phase |-> "renewal-refused", token |-> 4], Null>>',
          "/\\ deliveries = <<[seq |-> 1, nextAttemptAt |-> 4]>>",
          "/\\ deliverySearch = 1",
          "/\\ sent = <<>>",
        ],
      );
    expect(
      classifyCheck(expected, {
        status: 12,
        output: witness(["beginRenewal(0)", "expireClaim(0)"]),
      }).failure,
    ).toBeUndefined();
    expect(
      classifyCheck(expected, {
        status: 12,
        output: witness(["expireClaim(0)", "beginRenewal(0)"]),
      }).failure,
    ).toContain("trace");
  });
});
