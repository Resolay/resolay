import { expect, test } from "vitest";
import { classifyCheck, formalEntries } from "./formal.ts";

test("the three formal parts run every search and recording witness once", () => {
  const all = formalEntries();
  const parts = ["1", "2", "3"].map((part) => formalEntries(part));
  const key = ([file, , path]: (typeof all)[number]) => file + (path ?? "");
  const ordered = (entries: typeof all) =>
    entries.toSorted((a, b) => key(a).localeCompare(key(b)));
  expect(ordered(parts.flat())).toEqual(ordered(all));
  for (const part of parts) expect(part.length).toBeGreaterThan(0);
});

const inventory = {
  actions: ["beginWrite", "allocateSeq", "commitWrite"],
  invariants: ["gaplessCommitOrder", "noCommittedEventLost"],
};
const model = { inventory, minimumStates: 100 };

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

const completed = [
  frame,
  "Model checking completed. No error has been found.",
  "900 states generated, 100 distinct states found, 0 states left on queue.",
].join("\n");

test.each([
  ["a completed search", { status: 0, output: completed }, undefined],
  [
    "a violated invariant",
    {
      status: 12,
      output: `${frame}\nError: Invariant gaplessCommitOrder is violated.`,
    },
    "checker exit 12",
  ],
  [
    "a model that does not run",
    { status: 1, output: "" },
    "checker frame is missing or unreadable",
  ],
])("the check of %s has the expected result", (_, run, failure) => {
  expect(classifyCheck(model, run).failure).toBe(failure);
});
