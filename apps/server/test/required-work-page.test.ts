import {
  OutcomeId,
  ProjectId,
  RequiredWorkBucket,
  RequiredWorkPage,
  StatusId,
  type StatusType,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import { assert, expect, test } from "vitest";
import {
  type RequiredWorkSelection,
  requiredWorkPage,
  type VisibleRequiredWork,
} from "../src/domain/required-work-page.ts";
import { decodeCursor } from "../src/http/pagination.ts";

const uuid = (n: number | string) => `00000000-0000-7000-8000-00000000000${n}`;
const A = ProjectId.parse(uuid(1));
const B = ProjectId.parse(uuid(2));
const P = OutcomeId.parse(uuid(3));
const Q = OutcomeId.parse(uuid(4));
const R = OutcomeId.parse(uuid(5));

function row(
  n: number,
  origin: "initial" | "added",
  statusType: StatusType,
  teamId: ProjectId,
  outcomeId: OutcomeId | null,
  flags = "",
): VisibleRequiredWork {
  return {
    id: TaskId.parse(uuid(n)),
    identifier: TaskIdentifier.parse(`ENG-${n}`),
    title: "Prepare",
    statusId: StatusId.parse(uuid(7)),
    assigneeId: null,
    delegateId: null,
    teamId,
    outcomeId,
    statusType,
    origin,
    included: !flags.includes("excluded"),
    outsideScope: flags.includes("outside"),
    archived: flags.includes("archived"),
  };
}

const plain = [
  row(1, "initial", "completed", A, P),
  row(2, "initial", "started", A, P),
  row(3, "initial", "canceled", B, Q),
  row(4, "initial", "started", A, P, "excluded outside archived"),
  row(5, "added", "started", B, null, "outside"),
  row(6, "added", "backlog", A, P, "archived"),
  row(7, "added", "unstarted", B, R, "outside archived"),
  row(8, "added", "completed", A, P, "archived"),
  row(9, "added", "canceled", B, R, "outside"),
];
const counts = {
  ...{ initial: 4, added: 5, excluded: 1, required: 8, eligible: 4 },
  ...{ needsReview: 4, completed: 2, remaining: 1, canceled: 1 },
};

function read(options: Partial<RequiredWorkSelection> = {}, rows = plain) {
  const selection = { limit: 200, after: null, ...options };
  const page = requiredWorkPage(rows, { bucket: "required", ...selection });
  expect(RequiredWorkPage.parse(page)).toEqual(page);
  return { ...page, ids: page.data.map(({ id }) => Number(id.at(-1))) };
}

test("each bucket lists its members beside the same nine totals", () => {
  const members = {
    ...{ initial: [4, 3, 2, 1], added: [9, 8, 7, 6, 5], excluded: [4] },
    ...{ required: [9, 8, 7, 6, 5, 3, 2, 1], eligible: [8, 3, 2, 1] },
    ...{ needsReview: [9, 7, 6, 5], completed: [8, 1], remaining: [2] },
    canceled: [3],
  };
  for (const bucket of RequiredWorkBucket.options) {
    const page = read({ bucket });
    expect(page.ids).toEqual(members[bucket]);
    expect(page.counts).toEqual(counts);
    expect(page).toMatchObject({ completion: 2 / 3, nextCursor: null });
  }
  const both = ["outsideScope", "archivedUnfinished"];
  expect(read().data.map((task) => task.reviewReasons)).toEqual([
    ...[["outsideScope"], [], both, ["archivedUnfinished"], ["outsideScope"]],
    ...[[], [], []],
  ]);
  expect(read({ bucket: "excluded" }).data[0]?.reviewReasons).toEqual([]);
});

test("a task supplied twice is refused whole", () => {
  const refusal = /^Required work rows repeat a task\.$/;
  const same = [...plain, row(1, "initial", "completed", A, P)];
  expect(() => read({ limit: 1 }, same)).toThrow(refusal);
  const differing = [...plain, row(1, "added", "started", B, null, "outside")];
  expect(() => read({ bucket: "excluded" }, differing)).toThrow(refusal);
});

test("filters narrow the rows and keep the totals of the whole parent", () => {
  expect(read({ teamId: B }).ids).toEqual([9, 7, 5, 3]);
  expect(read({ bucket: "needsReview", outcomeId: P }).ids).toEqual([6]);
  const moved = read({ bucket: "needsReview", teamId: B, outcomeId: R });
  expect(moved.ids).toEqual([9, 7]);
  const empty = read({ teamId: B, outcomeId: P });
  expect(empty).toMatchObject({ ids: [], nextCursor: null, completion: 2 / 3 });
  expect(empty.counts).toEqual(counts);
});

test("a walk gives every task once and ends without a cursor", () => {
  const walk = (limit: number) => {
    const pages: number[][] = [];
    for (let after: string | null = null, more = true; more; ) {
      const page = read({ limit, after });
      expect(page.counts).toEqual(counts);
      pages.push(page.ids);
      const next = decodeCursor(page.nextCursor ?? undefined);
      assert(next.valid);
      after = next.after;
      more = after !== null;
    }
    return pages;
  };
  expect(walk(3)).toEqual([
    [9, 8, 7],
    [6, 5, 3],
    [2, 1],
  ]);
  expect(walk(4)).toEqual([
    [9, 8, 7, 6],
    [5, 3, 2, 1],
  ]);
  expect(read({ after: uuid(1) })).toMatchObject({ ids: [], nextCursor: null });
  const completed = read({ bucket: "completed", after: uuid(2) });
  expect(completed).toMatchObject({ ids: [1], nextCursor: null });
  expect(read({}, plain.toReversed())).toEqual(read());
});

test("a row that is no longer supplied leaves every page and total", () => {
  const lost = plain.filter((task) => task !== plain[6]);
  const next = read({ limit: 3, after: uuid(7) }, lost);
  expect(next.ids).toEqual([6, 5, 3]);
  expect(next.counts).toEqual({
    ...counts,
    ...{ added: 4, required: 7, needsReview: 3 },
  });
  expect(read({}, lost).ids).not.toContain(7);
  const none = read({}, []);
  expect(none).toMatchObject({ ids: [], nextCursor: null, completion: null });
  expect(new Set(Object.values(none.counts))).toEqual(new Set([0]));
});

test("scope comes from its flag and not from a missing Project", () => {
  const moved = [1, 2].map((n) =>
    row(n, "initial", "started", A, P, "outside"),
  );
  const review = read({}, moved);
  expect(review.counts).toMatchObject({
    required: 2,
    needsReview: 2,
    eligible: 0,
  });
  expect(review.completion).toBeNull();
  const shown = read({}, [row(1, "initial", "started", A, null)]);
  expect(shown.data[0]?.reviewReasons).toEqual([]);
  expect(shown.counts).toMatchObject({ eligible: 1, needsReview: 0 });
});
