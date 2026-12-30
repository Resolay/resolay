import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { getInviteRoute } from "@resolay/schema";
import { expect, test } from "vitest";
import {
  compareVersions,
  deliveredEventDifferences,
  differencesFromSeeded,
  everyItem,
  excerptOf,
  firstReleaseWithSection,
  groupsMissingFrom,
  isChatPing,
  type Json,
  type Manifest,
  manifestGaps,
  memberAccountSince,
  planSection,
  readBackProblems,
  redacted,
  sectionsRequiredFrom,
  seqsRunFromOneWithoutGap,
  sessionCaller,
  teamWebhookSince,
  type WrittenComment,
  withoutField,
} from "./upgrade-common.ts";

test("a failed invite preview shows no token", async () => {
  const receiver = createServer((_, response) => response.writeHead(404).end());
  await once(receiver.listen(0, "127.0.0.1"), "listening");
  const { port } = receiver.address() as AddressInfo;
  await expect(
    sessionCaller(`http://127.0.0.1:${port}`, "admin").call(getInviteRoute, {
      params: { token: "invite-token" },
    }),
  ).rejects.toThrow(
    "GET /api/v1/invite-tokens/[redacted] as admin answered 404",
  );
  receiver.close();
});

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

test("a nested volatile field drops only that field and ignores bodies without its parent", () => {
  const field = ["passwordSessions", "sessions"];
  expect(
    withoutField({ passwordSessions: { sessions: 4, people: 2 } }, field),
  ).toEqual({ passwordSessions: { people: 2 } });
  const before = { passwordSignIn: true };
  expect(withoutField(before, field)).toStrictEqual(before);
});

test("a start point before 0.7.0 is sent a webhook with a team filter and no kind, and every other one a team webhook without a team filter", () => {
  const types = ["task.*", "comment.*"];
  for (const startPoint of ["0.1.0", "0.6.9"]) {
    expect(teamWebhookSince(startPoint, "t1")).toEqual({
      filter: { types, projectIds: ["t1"] },
    });
  }
  for (const startPoint of ["0.7.0", "0.8.0", undefined]) {
    expect(teamWebhookSince(startPoint, "t1")).toEqual({
      resource: "team",
      teamId: "t1",
      filter: { types },
    });
  }
});

test("a member's account from before 0.8.0 is expected to gain only the webhook scope", () => {
  const seeded = { id: "m1", scopes: ["read"] };
  const gained = { id: "m1", scopes: ["read", "webhooks:manage"] };
  for (const startPoint of ["0.1.0", "0.7.9"]) {
    const expected = memberAccountSince(seeded, startPoint);
    expect(differencesFromSeeded(expected, gained)).toEqual([]);
    for (const other of [
      seeded,
      { ...gained, id: "m2" },
      { ...gained, scopes: ["read", "admin"] },
      { ...gained, scopes: ["read", "webhooks:manage", "admin"] },
    ]) {
      expect(differencesFromSeeded(expected, other)).not.toEqual([]);
    }
  }
  for (const startPoint of ["0.8.0", "1.0.0", undefined]) {
    expect(memberAccountSince(seeded, startPoint)).toBe(seeded);
  }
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

const amongComments = "the task's comments";

test("a written comment reads back with its id, author, type and body", () => {
  const { what, ...listed } = writtenByToken;
  expect(
    readBackProblems(
      [{ ...listed, parentId: null, deletedAt: null }],
      [writtenByToken],
      amongComments,
    ),
  ).toEqual([]);
});

test("a written comment that reads back with another author fails naming the comment and the field", () => {
  const { what, ...listed } = writtenByToken;
  expect(
    readBackProblems(
      [{ ...listed, authorId: "admin" }],
      [writtenByToken],
      amongComments,
    ),
  ).toEqual([
    'the member\'s comment by token c1 reads back with authorId "admin", not "member"',
  ]);
});

test("a written comment missing from the list fails naming the comment", () => {
  expect(readBackProblems([], [writtenByToken], amongComments)).toEqual([
    "the member's comment by token c1 is not among the task's comments",
  ]);
});

const labelsSince010 = { name: "labels", since: "0.1.0" } as const;
const chatSince030 = { name: "chat integrations", since: "0.3.0" } as const;
const missingLabels = ["POST /api/v1/labels"];

test("a section whose routes the server offers runs", () => {
  expect(planSection(labelsSince010, [], "0.2.0")).toEqual({ decision: "run" });
  expect(planSection(chatSince030, [], "0.1.0")).toEqual({ decision: "run" });
});

test("a section the start point supports must run, so a missing route fails it", () => {
  for (const startPoint of ["0.1.0", "0.2.0"]) {
    expect(planSection(labelsSince010, missingLabels, startPoint)).toEqual({
      decision: "fail",
      because: `the server lacks POST /api/v1/labels, though the start point ${startPoint} is at or after 0.1.0, the first release with the labels section`,
    });
  }
});

test("a section newer than the start point may be skipped", () => {
  expect(
    planSection(chatSince030, ["POST /api/v1/chat-integrations"], "0.2.0"),
  ).toEqual({
    decision: "skip",
    because:
      "the start point 0.2.0 predates 0.3.0, the first release with the chat integrations section, and the server lacks POST /api/v1/chat-integrations",
  });
});

test("without a start point the server is as new as the scripts, so a missing route fails", () => {
  expect(planSection(chatSince030, missingLabels, undefined).decision).toBe(
    "fail",
  );
});

test("versions compare numerically, part by part", () => {
  expect(compareVersions("0.10.0", "0.9.0")).toBeGreaterThan(0);
  expect(compareVersions("0.9.9", "1.0.0")).toBeLessThan(0);
  expect(compareVersions("0.2.0", "0.2.0")).toBe(0);
  expect(
    planSection({ name: "labels", since: "0.10.0" }, missingLabels, "0.9.0")
      .decision,
  ).toBe("skip");
  expect(() => compareVersions("v0.1.0", "0.1.0")).toThrow(
    "v0.1.0 is not a version such as 0.1.0.",
  );
});

const beforeEverySection = "0.0.9";

const held = { id: "u1", headers: {} };
const completeManifest: Manifest = {
  sections: [
    "people",
    "personal access token",
    "agent",
    "agent webhook",
    "workspace webhook",
    "tasks and hand-offs",
    "chat integrations",
  ],
  callers: {
    admin: { kind: "password", email: "admin@example.test", password: "a" },
    member: { kind: "password", email: "member@example.test", password: "m" },
    memberToken: { kind: "personalAccessToken", token: "t" },
    agent: { kind: "clientCredentials", clientId: "c", clientSecret: "s" },
  },
  signedIn: { admin: held, member: held, memberToken: held, agent: held },
  snapshots: (
    [
      "people",
      "personal access token",
      "agent",
      "agent webhook",
      "workspace webhook",
      "tasks and hand-offs",
      "chat integrations",
    ] as const
  ).map((section) => ({ section, caller: "admin", path: "/", body: null })),
  webhooks: (["agent webhook", "workspace webhook"] as const).map(
    (section) => ({
      section,
      webhookId: `w-${section}`,
      receiverPath: `/${section}`,
      secret: "whsec_x",
      lastSeq: 1,
    }),
  ),
  chats: (["slack", "discord"] as const).map((target) => ({
    section: "chat integrations",
    integrationId: `i-${target}`,
    target,
    manager: "admin",
    receiverPath: `/${target}`,
  })),
  handOff: { taskId: "t1", agentId: "a1", agentHandle: "agent" },
  identityFixture: null,
  pendingInvite: null,
  projectCounters: [
    { id: "p1", key: "ONE", nextNumber: 2 },
    { id: "p2", key: "TWO", nextNumber: 2 },
  ],
  events: [{ seq: 1 }],
};

test("a manifest of a seed that ran the identity providers section needs the identity fixture", () => {
  expect(
    manifestGaps(
      {
        ...completeManifest,
        sections: ["identity providers"],
        snapshots: [
          {
            section: "identity providers",
            caller: "admin",
            path: "/api/v1/admin/identity-providers",
            body: null,
          },
        ],
      },
      beforeEverySection,
    ),
  ).toEqual(["the identity fixture"]);
});

test("a manifest with everything its sections promise has no gaps", () => {
  expect(manifestGaps(completeManifest, beforeEverySection)).toEqual([]);
});

test("a manifest without the sessions and tokens that its callers hold is refused", () => {
  expect(
    manifestGaps({ ...completeManifest, signedIn: {} }, beforeEverySection),
  ).toContain("the session or token that the agent already holds");
});

test("a manifest without webhooks lacks both webhook endpoints", () => {
  expect(
    manifestGaps({ ...completeManifest, webhooks: [] }, beforeEverySection),
  ).toEqual([
    "the agent webhook's ID, receiver path and secret",
    "the workspace webhook's ID, receiver path and secret",
  ]);
});

test("a manifest whose seed left out a section that its start point must run is refused, whatever the seed reports", () => {
  const withoutWebhookSections = {
    ...completeManifest,
    sections: completeManifest.sections.filter(
      (section) => !section.endsWith("webhook"),
    ),
    webhooks: [],
  };
  expect(manifestGaps(withoutWebhookSections, beforeEverySection)).toEqual([]);
  const gaps = manifestGaps(withoutWebhookSections, "0.1.0");
  expect(gaps).toContain(
    "the agent webhook section, which start point 0.1.0 must run",
  );
  expect(gaps).toContain(
    "the workspace webhook section, which start point 0.1.0 must run",
  );
});

test("saved views join the required snapshots in the first release with favorites", () => {
  const all = Object.keys(firstReleaseWithSection);
  expect(sectionsRequiredFrom("0.1.0")).toEqual(
    all.filter((s) => s !== "saved views"),
  );
  expect(sectionsRequiredFrom("0.9.0")).not.toContain("saved views");
  expect(sectionsRequiredFrom("0.10.0")).toEqual(all);
  expect(sectionsRequiredFrom("0.10.2")).toEqual(all);
  expect(sectionsRequiredFrom(undefined)).toEqual(all);
  expect(sectionsRequiredFrom(beforeEverySection)).toEqual([]);
});

test("a manifest lacks what each section that ran promised", () => {
  const { member, memberToken, agent, ...adminOnly } = completeManifest.callers;
  expect(
    manifestGaps(
      {
        ...completeManifest,
        callers: adminOnly,
        chats: completeManifest.chats.filter((chat) => chat.target === "slack"),
        handOff: null,
        events: [],
        snapshots: completeManifest.snapshots.filter(
          (snapshot) => snapshot.section !== "agent",
        ),
      },
      beforeEverySection,
    ),
  ).toEqual([
    "an event history",
    "the member's password",
    "the member's personal access token",
    "the agent's client ID and secret",
    "a snapshot of the agent section",
    "the hand-off target",
    "the discord chat integration",
  ]);
});

test("a section that did not run promises nothing", () => {
  expect(
    manifestGaps(
      {
        ...completeManifest,
        sections: ["people"],
        webhooks: [],
        chats: [],
        handOff: null,
      },
      beforeEverySection,
    ),
  ).toEqual([]);
});

test("a manifest that does not list its sections is refused", () => {
  const { sections, ...unlisted } = completeManifest;
  expect(manifestGaps(unlisted as Manifest, "0.1.0")).toEqual([
    "the list of the sections the seed ran",
  ]);
});

test("seqs pass only when they run from 1 without a gap", () => {
  expect(seqsRunFromOneWithoutGap([1, 2, 3])).toBe(true);
  expect(seqsRunFromOneWithoutGap([1, 3])).toBe(false);
  expect(seqsRunFromOneWithoutGap([2, 3])).toBe(false);
  expect(seqsRunFromOneWithoutGap([1, 2, 2])).toBe(false);
});

test("a required section that keeps only its list read lacks the single task, its timeline and its graph", () => {
  const gaps = manifestGaps(
    {
      ...completeManifest,
      snapshots: [
        {
          section: "tasks and hand-offs",
          caller: "admin",
          path: "/api/v1/tasks?limit=200",
          body: null,
        },
      ],
    },
    "0.1.0",
  );
  expect(gaps).toContain(
    "a snapshot of one task in the tasks and hand-offs section",
  );
  expect(gaps).toContain(
    "a snapshot of a task's timeline in the tasks and hand-offs section",
  );
  expect(gaps).toContain(
    "a snapshot of a task's graph in the tasks and hand-offs section",
  );
  expect(gaps).not.toContain(
    "a snapshot of a task list in the tasks and hand-offs section",
  );
});

test("a manifest whose comment snapshots lack a comment type that its start point has is refused", () => {
  const gaps = manifestGaps(
    {
      ...completeManifest,
      sections: [...completeManifest.sections, "comments"],
      snapshots: [
        {
          section: "comments",
          caller: "admin",
          path: "/api/v1/tasks/01a28f02-2534-7993-8678-6eba16d0d353/comments?limit=200",
          body: { data: [{ type: "comment" }, { type: "handoff" }] },
        },
      ],
    },
    "0.1.0",
  );
  expect(gaps).toContain("a seeded comment of type agent_progress");
  expect(gaps).not.toContain("a seeded comment of type comment");
  expect(gaps).not.toContain(
    "a snapshot of a task's comments in the comments section",
  );
});

const listedEvent = {
  id: "e1",
  seq: 73,
  type: "comment.created",
  taskId: "t1",
  projectId: "p1",
  subject: { type: "comment", id: "c1" },
  actor: { id: "u1", kind: "human" },
  data: { object: { id: "c1", body: "The upgrade is done." } },
};

test("a delivery with the event that the API lists has no difference, whatever else its viewer sees", () => {
  expect(
    deliveredEventDifferences(listedEvent, {
      ...listedEvent,
      data: { ...listedEvent.data, context: { viewer: "agent" } },
    }),
  ).toEqual([]);
});

test("a delivery that carries another event's body under the expected id differs at the fields that changed", () => {
  const paths = deliveredEventDifferences(listedEvent, {
    ...listedEvent,
    subject: { type: "comment", id: "c2" },
    data: { object: { id: "c2", body: "Another comment." } },
  }).map(({ path }) => path);
  expect(paths).toEqual(["$.subject.id", "$.object", "$.body"]);
});

test("a hand-off delivery to another delegate differs at the delegate", () => {
  const delegated = {
    ...listedEvent,
    type: "task.delegated",
    data: { delegate: { current: { id: "a1" } }, handoff: { id: "n1" } },
  };
  expect(
    deliveredEventDifferences(delegated, {
      ...delegated,
      data: { delegate: { current: { id: "a2" } }, handoff: { id: "n1" } },
    }).map(({ path }) => path),
  ).toEqual(["$.delegate"]);
});

test("a hand-off delivery with the right note id and another note text differs at the note's body", () => {
  const delegated = {
    ...listedEvent,
    type: "task.delegated",
    data: {
      delegate: { current: { id: "a1" } },
      handoff: { id: "n1", body: "Carry on after the upgrade." },
    },
  };
  expect(
    deliveredEventDifferences(delegated, {
      ...delegated,
      data: {
        delegate: { current: { id: "a1" } },
        handoff: { id: "n1", body: "Another note." },
      },
    }).map(({ path }) => path),
  ).toEqual(["$.handoffBody"]);
});

test("a pending invitation requires its token and preview", () => {
  const manifest = {
    ...completeManifest,
    sections: ["pending invitation"] as Manifest["sections"],
    snapshots: [
      {
        section: "pending invitation" as const,
        caller: "admin" as const,
        path: "/api/v1/invites",
        body: null,
      },
    ],
  };
  expect(manifestGaps(manifest, "0.0.1")).toContain(
    "the pending invitation token and preview",
  );
  expect(
    manifestGaps(
      {
        ...manifest,
        pendingInvite: { token: "token", preview: { email: "a@example.test" } },
      },
      "0.0.1",
    ),
  ).not.toContain("the pending invitation token and preview");
});

test("the task section requires both project counters", () => {
  const manifest = { ...completeManifest, projectCounters: [] };
  expect(manifestGaps(manifest, "0.0.1")).toContain("the two project counters");
});
