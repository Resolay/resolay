import { expect, test } from "vitest";
import {
  differencesFromSeeded,
  everyItem,
  type Json,
  seqsRunFromOneWithoutGap,
  withoutField,
} from "./upgrade-common.ts";

const seeded: Json = {
  id: "t1",
  title: "Add CSV export",
  labels: [{ name: "api" }, { name: "web" }],
  owner: { id: "a1", handle: "admin" },
};

const differingPaths = (current: Json) =>
  differencesFromSeeded(seeded, current).map((difference) => difference.path);

test("a body equal to the seeded one reads back", () => {
  expect(differingPaths(structuredClone(seeded))).toEqual([]);
});

test("a field the upgrade added reads back", () => {
  expect(
    differingPaths({
      ...(seeded as object),
      hasPassword: true,
      owner: { id: "a1", handle: "admin", ownerId: null },
    }),
  ).toEqual([]);
});

test("a changed value fails at its path", () => {
  expect(
    differingPaths({ ...(seeded as object), owner: { id: "a1", handle: "x" } }),
  ).toEqual(["$.owner.handle"]);
});

test("a missing field fails at its path", () => {
  expect(
    differingPaths({ ...(seeded as object), owner: { id: "a1" } }),
  ).toEqual(["$.owner.handle"]);
});

test("a shorter list fails at the list", () => {
  expect(
    differingPaths({ ...(seeded as object), labels: [{ name: "api" }] }),
  ).toEqual(["$.labels"]);
});

test("a reordered list fails at each moved item", () => {
  expect(
    differingPaths({
      ...(seeded as object),
      labels: [{ name: "web" }, { name: "api" }],
    }),
  ).toEqual(["$.labels[0].name", "$.labels[1].name"]);
});

test("a value that changed kind fails at its path", () => {
  expect(differingPaths({ ...(seeded as object), labels: null })).toEqual([
    "$.labels",
  ]);
});

test("a volatile field leaves the seeded body of every list item", () => {
  expect(
    withoutField(
      {
        data: [
          { id: "k1", lastUsedAt: "2026-12-19T00:00:00.000Z" },
          { id: "k2", lastUsedAt: null },
        ],
        nextCursor: null,
      },
      ["data", everyItem, "lastUsedAt"],
    ),
  ).toEqual({ data: [{ id: "k1" }, { id: "k2" }], nextCursor: null });
});

test("seqs pass only when they run from 1 without a gap", () => {
  expect(seqsRunFromOneWithoutGap([1, 2, 3])).toBe(true);
  expect(seqsRunFromOneWithoutGap([1, 3])).toBe(false);
  expect(seqsRunFromOneWithoutGap([2, 3])).toBe(false);
  expect(seqsRunFromOneWithoutGap([1, 2, 2])).toBe(false);
});
