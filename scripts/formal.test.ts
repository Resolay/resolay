import { describe, expect, test } from "vitest";
import { classifyCheck } from "./formal.ts";

const model = { minimumStates: 100 };
const mutant = { status: 12, invariant: "gaplessCommitOrder" };

function completed(distinct: number, queued = 0): string {
  return [
    "Model checking completed. No error has been found.",
    `900 states generated, ${distinct} distinct states found, ${queued} states left on queue.`,
  ].join("\n");
}

describe("formal checker output", () => {
  test("accepts a completed search with enough distinct states", () => {
    expect(
      classifyCheck(model, { status: 0, output: completed(100) }),
    ).toMatchObject({
      failure: undefined,
      distinct: 100,
      result: "PASS",
    });
  });

  test.each([
    "tla-ts calls no allocateSeq: unsupported parameter",
    "tla-ts checks 3 of the 4 functions that event-log.tla.ts exports",
    "Warning: unsupported operation",
  ])("rejects a completed search that reports %s", (diagnostic) => {
    expect(
      classifyCheck(model, {
        status: 0,
        output: `${diagnostic}\n${completed(100)}`,
      }).failure,
    ).toBeDefined();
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

  test("rejects a timeout even when its output resembles a pass", () => {
    const error = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    expect(
      classifyCheck(model, { status: null, output: completed(100), error })
        .failure,
    ).toBe("timed out");
  });

  test("requires the mutant's exact exit status and named invariant", () => {
    const output = "Error: Invariant gaplessCommitOrder is violated.";
    expect(
      classifyCheck(mutant, { status: 12, output }).failure,
    ).toBeUndefined();
    expect(classifyCheck(mutant, { status: 14, output }).failure).toBeDefined();
    expect(
      classifyCheck(mutant, {
        status: 12,
        output: "Error: Invariant other is violated.",
      }).failure,
    ).toBeDefined();
  });
});
