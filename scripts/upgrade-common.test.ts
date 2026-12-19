import { expect, test } from "vitest";
import {
  commentReadBackProblems,
  differencesFromSeeded,
  everyItem,
  excerptOf,
  groupsMissingFrom,
  isChatPing,
  type Json,
  redacted,
  seqsRunFromOneWithoutGap,
  type WrittenComment,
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

test("every secret a response can carry is redacted by its key", () => {
  const answer = {
    secret: "whsec_webhook",
    clientSecret: "agent client secret",
    client_secret: "form client secret",
    token: "setup token",
    access_token: "bearer token",
    refresh_token: "refresh token",
    password: "upgrade admin password",
  };
  expect(redacted(answer)).toEqual(
    Object.fromEntries(Object.keys(answer).map((key) => [key, "[redacted]"])),
  );
});

test("a URL keeps its address but loses the token it carries", () => {
  expect(
    redacted({ url: "https://resolay.example.test/invite#token=abc123" }),
  ).toEqual({ url: "https://resolay.example.test/invite#token=[redacted]" });
  expect(
    redacted({ url: "https://resolay.example.test/link?token=abc&next=%2F" }),
  ).toEqual({
    url: "https://resolay.example.test/link?token=[redacted]&next=%2F",
  });
});

test("redaction reaches nested objects and list items", () => {
  expect(
    redacted({
      data: [{ id: "w1", secret: "whsec_one" }],
      created: { token: "t" },
    }),
  ).toEqual({
    data: [{ id: "w1", secret: "[redacted]" }],
    created: { token: "[redacted]" },
  });
});

test("a key that only names a secret keeps its value", () => {
  const answer = {
    passwordSignIn: true,
    hasPassword: false,
    tokenId: "k1",
    clientSecretCreatedAt: "2026-12-19T00:00:00.000Z",
  };
  expect(redacted(answer)).toEqual(answer);
});

test("an excerpt redacts before it cuts, so no part of a secret shows", () => {
  const body = JSON.stringify({ id: "a1", clientSecret: "x".repeat(600) });
  expect(excerptOf(body, 40)).toBe('{"id":"a1","clientSecret":"[redacted]"}');
  expect(excerptOf(body, 10)).not.toContain("x");
});

test("an excerpt of a body that is not JSON is the body cut to length", () => {
  expect(excerptOf("Bad Gateway from the proxy", 11)).toBe("Bad Gateway");
});

test("an inbox lacks exactly the expected groups no notification names", () => {
  const groupOf = (taskId: string): Json => ({
    id: `n-${taskId}`,
    task: { id: taskId },
  });
  const delegated = { taskId: "t1", because: "the task handed to the member" };
  const assigned = { taskId: "t2", because: "the task assigned to the member" };
  expect(
    groupsMissingFrom([groupOf("t1"), groupOf("t3")], [delegated, assigned]),
  ).toEqual([assigned]);
  expect(
    groupsMissingFrom([groupOf("t2"), groupOf("t1")], [delegated, assigned]),
  ).toEqual([]);
});

const connected = "Resolay is connected to this channel.";
const slackPing = JSON.stringify({
  text: connected,
  blocks: [{ type: "section", text: { type: "mrkdwn", text: connected } }],
});
const discordPing = JSON.stringify({
  content: connected,
  allowed_mentions: { parse: [] },
});

test("a chat ping is the connected line in its target's own payload", () => {
  expect(isChatPing("slack", slackPing)).toBe(true);
  expect(isChatPing("discord", discordPing)).toBe(true);
  expect(isChatPing("slack", discordPing)).toBe(false);
  expect(isChatPing("discord", slackPing)).toBe(false);
});

test("a hand-off posted to the same channel is not a ping", () => {
  const line = "Avery Admin delegated ENG-1 Add CSV export to Upgrade agent";
  expect(
    isChatPing(
      "slack",
      JSON.stringify({
        text: line,
        blocks: [{ type: "section", text: { type: "mrkdwn", text: line } }],
      }),
    ),
  ).toBe(false);
  expect(
    isChatPing(
      "discord",
      JSON.stringify({
        content: line,
        embeds: [{ title: "ENG-1 Add CSV export" }],
        allowed_mentions: { parse: [] },
      }),
    ),
  ).toBe(false);
  expect(isChatPing("slack", "not json")).toBe(false);
});

const writtenByToken: WrittenComment = {
  what: "the member's comment by token",
  id: "c1",
  authorId: "member",
  type: "comment",
  body: "Commented with a token.",
};

test("a written comment reads back with its id, author, type and body", () => {
  const { what, ...listed } = writtenByToken;
  expect(
    commentReadBackProblems(
      [{ ...listed, parentId: null, deletedAt: null }],
      [writtenByToken],
    ),
  ).toEqual([]);
});

test("a written comment that reads back with another author fails naming the comment and the field", () => {
  const { what, ...listed } = writtenByToken;
  expect(
    commentReadBackProblems(
      [{ ...listed, authorId: "admin" }],
      [writtenByToken],
    ),
  ).toEqual([
    'the member\'s comment by token c1 reads back with authorId "admin", not "member"',
  ]);
});

test("a written comment missing from the list fails naming the comment", () => {
  expect(commentReadBackProblems([], [writtenByToken])).toEqual([
    "the member's comment by token c1 is not among the task's comments",
  ]);
});

test("seqs pass only when they run from 1 without a gap", () => {
  expect(seqsRunFromOneWithoutGap([1, 2, 3])).toBe(true);
  expect(seqsRunFromOneWithoutGap([1, 3])).toBe(false);
  expect(seqsRunFromOneWithoutGap([2, 3])).toBe(false);
  expect(seqsRunFromOneWithoutGap([1, 2, 2])).toBe(false);
});
