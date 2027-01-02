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

test.each<[string, Json, string[]]>([
  ["a body equal to the seeded one reads back", structuredClone(seeded), []],
  [
    "a field the upgrade added reads back",
    {
      ...(seeded as object),
      hasPassword: true,
      owner: { id: "a1", handle: "admin", ownerId: null },
    },
    [],
  ],
  [
    "a changed value fails at its path",
    { ...(seeded as object), owner: { id: "a1", handle: "x" } },
    ["$.owner.handle"],
  ],
  [
    "a missing field fails at its path",
    { ...(seeded as object), owner: { id: "a1" } },
    ["$.owner.handle"],
  ],
  [
    "a shorter list fails at the list",
    { ...(seeded as object), labels: [{ name: "api" }] },
    ["$.labels"],
  ],
  [
    "a reordered list fails at each moved item",
    { ...(seeded as object), labels: [{ name: "web" }, { name: "api" }] },
    ["$.labels[0].name", "$.labels[1].name"],
  ],
  [
    "a value that changed kind fails at its path",
    { ...(seeded as object), labels: null },
    ["$.labels"],
  ],
])("%s", (_title, current, paths) => {
  expect(differingPaths(current)).toEqual(paths);
});

const sessionsField = ["passwordSessions", "sessions"];

test.each<[string, Json, Parameters<typeof withoutField>[1], Json]>([
  [
    "a volatile field leaves the seeded body of every list item",
    {
      data: [
        { id: "k1", lastUsedAt: "2026-12-19T00:00:00.000Z" },
        { id: "k2", lastUsedAt: null },
      ],
      nextCursor: null,
    },
    ["data", everyItem, "lastUsedAt"],
    { data: [{ id: "k1" }, { id: "k2" }], nextCursor: null },
  ],
  [
    "a nested volatile field drops only that field",
    { passwordSessions: { sessions: 4, people: 2 } },
    sessionsField,
    { passwordSessions: { people: 2 } },
  ],
  [
    "a nested volatile field ignores bodies without its parent",
    { passwordSignIn: true },
    sessionsField,
    { passwordSignIn: true },
  ],
])("%s", (_title, body, field, expected) => {
  expect(withoutField(body, field)).toStrictEqual(expected);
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

const secretsByKey = {
  secret: "whsec_webhook",
  clientSecret: "agent client secret",
  client_secret: "form client secret",
  token: "setup token",
  access_token: "bearer token",
  refresh_token: "refresh token",
  password: "upgrade admin password",
};
const namingSecrets = {
  passwordSignIn: true,
  hasPassword: false,
  tokenId: "k1",
  clientSecretCreatedAt: "2026-12-19T00:00:00.000Z",
};

test.each<[string, Json, Json]>([
  [
    "every secret a response can carry is redacted by its key",
    secretsByKey,
    Object.fromEntries(
      Object.keys(secretsByKey).map((key) => [key, "[redacted]"]),
    ),
  ],
  [
    "a URL keeps its address but loses the token in its fragment",
    { url: "https://resolay.example.test/invite#token=abc123" },
    { url: "https://resolay.example.test/invite#token=[redacted]" },
  ],
  [
    "a URL keeps its address but loses the token in its query",
    { url: "https://resolay.example.test/link?token=abc&next=%2F" },
    { url: "https://resolay.example.test/link?token=[redacted]&next=%2F" },
  ],
  [
    "redaction reaches nested objects and list items",
    { data: [{ id: "w1", secret: "whsec_one" }], created: { token: "t" } },
    {
      data: [{ id: "w1", secret: "[redacted]" }],
      created: { token: "[redacted]" },
    },
  ],
  [
    "a key that only names a secret keeps its value",
    namingSecrets,
    namingSecrets,
  ],
])("%s", (_title, answer, expected) => {
  expect(redacted(answer)).toEqual(expected);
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

const line = "Avery Admin delegated ENG-1 Add CSV export to Upgrade agent";

test.each<[string, Parameters<typeof isChatPing>[0], string, boolean]>([
  ["a Slack ping is a Slack ping", "slack", slackPing, true],
  ["a Discord ping is a Discord ping", "discord", discordPing, true],
  ["a Discord payload is no Slack ping", "slack", discordPing, false],
  ["a Slack payload is no Discord ping", "discord", slackPing, false],
  [
    "a hand-off posted to the same Slack channel is not a ping",
    "slack",
    JSON.stringify({
      text: line,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: line } }],
    }),
    false,
  ],
  [
    "a hand-off posted to the same Discord channel is not a ping",
    "discord",
    JSON.stringify({
      content: line,
      embeds: [{ title: "ENG-1 Add CSV export" }],
      allowed_mentions: { parse: [] },
    }),
    false,
  ],
  ["text that is not JSON is not a ping", "slack", "not json", false],
])("%s", (_title, target, payload, ping) => {
  expect(isChatPing(target, payload)).toBe(ping);
});

const writtenByToken: WrittenComment = {
  what: "the member's comment by token",
  id: "c1",
  authorId: "member",
  type: "comment",
  body: "Commented with a token.",
};

const amongComments = "the task's comments";

const { what, ...listedComment } = writtenByToken;

test.each<[string, Parameters<typeof readBackProblems>[0], string[]]>([
  [
    "a written comment reads back with its id, author, type and body",
    [{ ...listedComment, parentId: null, deletedAt: null }],
    [],
  ],
  [
    "a written comment that reads back with another author fails naming the comment and the field",
    [{ ...listedComment, authorId: "admin" }],
    [
      'the member\'s comment by token c1 reads back with authorId "admin", not "member"',
    ],
  ],
  [
    "a written comment missing from the list fails naming the comment",
    [],
    ["the member's comment by token c1 is not among the task's comments"],
  ],
])("%s", (_title, listed, problems) => {
  expect(readBackProblems(listed, [writtenByToken], amongComments)).toEqual(
    problems,
  );
});

const labelsSince010 = { name: "labels", since: "0.1.0" } as const;
const chatSince030 = { name: "chat integrations", since: "0.3.0" } as const;
const missingLabels = ["POST /api/v1/labels"];

const lacksLabels = (startPoint: string) => ({
  decision: "fail",
  because: `the server lacks POST /api/v1/labels, though the start point ${startPoint} is at or after 0.1.0, the first release with the labels section`,
});

test.each<[string, ...Parameters<typeof planSection>, object]>([
  [
    "a labels section whose routes the server offers runs",
    labelsSince010,
    [],
    "0.2.0",
    { decision: "run" },
  ],
  [
    "a section newer than the start point runs when its routes are offered",
    chatSince030,
    [],
    "0.1.0",
    { decision: "run" },
  ],
  [
    "a missing route fails a section in the release that introduced it",
    labelsSince010,
    missingLabels,
    "0.1.0",
    lacksLabels("0.1.0"),
  ],
  [
    "a missing route fails a section that the start point supports",
    labelsSince010,
    missingLabels,
    "0.2.0",
    lacksLabels("0.2.0"),
  ],
  [
    "a section newer than the start point may be skipped",
    chatSince030,
    ["POST /api/v1/chat-integrations"],
    "0.2.0",
    {
      decision: "skip",
      because:
        "the start point 0.2.0 predates 0.3.0, the first release with the chat integrations section, and the server lacks POST /api/v1/chat-integrations",
    },
  ],
  [
    "without a start point the server is as new as the scripts, so a missing route fails",
    chatSince030,
    missingLabels,
    undefined,
    expect.objectContaining({ decision: "fail" }),
  ],
])("%s", (_title, section, missing, startPoint, plan) => {
  expect(planSection(section, missing, startPoint)).toEqual(plan);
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

const withoutWebhookSections: Manifest = {
  ...completeManifest,
  sections: completeManifest.sections.filter(
    (section) => !section.endsWith("webhook"),
  ),
  webhooks: [],
};
const { member, memberToken, agent, ...adminOnly } = completeManifest.callers;
const { sections, ...unlisted } = completeManifest;

test.each<[string, Manifest, string, string[]]>([
  [
    "a manifest of a seed that ran the identity providers section needs the identity fixture",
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
    ["the identity fixture"],
  ],
  [
    "a manifest with everything its sections promise has no gaps",
    completeManifest,
    beforeEverySection,
    [],
  ],
  [
    "a manifest without webhooks lacks both webhook endpoints",
    { ...completeManifest, webhooks: [] },
    beforeEverySection,
    [
      "the agent webhook's ID, receiver path and secret",
      "the workspace webhook's ID, receiver path and secret",
    ],
  ],
  [
    "a manifest that left out sections has no gaps before any release requires them",
    withoutWebhookSections,
    beforeEverySection,
    [],
  ],
  [
    "a manifest lacks what each section that ran promised",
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
    [
      "an event history",
      "the member's password",
      "the member's personal access token",
      "the agent's client ID and secret",
      "a snapshot of the agent section",
      "the hand-off target",
      "the discord chat integration",
    ],
  ],
  [
    "a section that did not run promises nothing",
    {
      ...completeManifest,
      sections: ["people"],
      webhooks: [],
      chats: [],
      handOff: null,
    },
    beforeEverySection,
    [],
  ],
  [
    "a manifest that does not list its sections is refused",
    unlisted as Manifest,
    "0.1.0",
    ["the list of the sections the seed ran"],
  ],
])("%s", (_title, manifest, startPoint, gaps) => {
  expect(manifestGaps(manifest, startPoint)).toEqual(gaps);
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

test("seqs pass only when they run from 1 without a gap", () => {
  expect(seqsRunFromOneWithoutGap([1, 2, 3])).toBe(true);
  expect(seqsRunFromOneWithoutGap([1, 3])).toBe(false);
  expect(seqsRunFromOneWithoutGap([2, 3])).toBe(false);
  expect(seqsRunFromOneWithoutGap([1, 2, 2])).toBe(false);
});

const invitation: Manifest = {
  ...completeManifest,
  sections: ["pending invitation"],
  snapshots: [
    {
      section: "pending invitation",
      caller: "admin",
      path: "/api/v1/invites",
      body: null,
    },
  ],
};
const noInvitation = "the pending invitation token and preview";

test.each<[string, Manifest, string, string[], string[]]>([
  [
    "a manifest without the sessions and tokens that its callers hold is refused",
    { ...completeManifest, signedIn: {} },
    beforeEverySection,
    ["the session or token that the agent already holds"],
    [],
  ],
  [
    "a manifest whose seed left out a section that its start point must run is refused, whatever the seed reports",
    withoutWebhookSections,
    "0.1.0",
    [
      "the agent webhook section, which start point 0.1.0 must run",
      "the workspace webhook section, which start point 0.1.0 must run",
    ],
    [],
  ],
  [
    "a required section that keeps only its list read lacks the single task, its timeline and its graph",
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
    [
      "a snapshot of one task in the tasks and hand-offs section",
      "a snapshot of a task's timeline in the tasks and hand-offs section",
      "a snapshot of a task's graph in the tasks and hand-offs section",
    ],
    ["a snapshot of a task list in the tasks and hand-offs section"],
  ],
  [
    "a manifest whose comment snapshots lack a comment type that its start point has is refused",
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
    ["a seeded comment of type agent_progress"],
    [
      "a seeded comment of type comment",
      "a snapshot of a task's comments in the comments section",
    ],
  ],
  [
    "a pending invitation requires its token and preview",
    invitation,
    "0.0.1",
    [noInvitation],
    [],
  ],
  [
    "a pending invitation with its token and preview lacks neither",
    {
      ...invitation,
      pendingInvite: { token: "token", preview: { email: "a@example.test" } },
    },
    "0.0.1",
    [],
    [noInvitation],
  ],
  [
    "the task section requires both project counters",
    { ...completeManifest, projectCounters: [] },
    "0.0.1",
    ["the two project counters"],
    [],
  ],
])("%s", (_title, manifest, startPoint, present, absent) => {
  const gaps = manifestGaps(manifest, startPoint);
  expect(gaps).toEqual(expect.arrayContaining(present));
  expect(gaps.filter((gap) => absent.includes(gap))).toEqual([]);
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

const delegated = {
  ...listedEvent,
  type: "task.delegated",
  data: { delegate: { current: { id: "a1" } }, handoff: { id: "n1" } },
};
const noted = {
  ...delegated,
  data: {
    ...delegated.data,
    handoff: { id: "n1", body: "Carry on after the upgrade." },
  },
};

type Delivery = Parameters<typeof deliveredEventDifferences>;

test.each<[string, ...Delivery, string[]]>([
  [
    "a delivery with the event that the API lists has no difference, whatever else its viewer sees",
    listedEvent,
    {
      ...listedEvent,
      data: { ...listedEvent.data, context: { viewer: "agent" } },
    },
    [],
  ],
  [
    "a delivery that carries another event's body under the expected id differs at the fields that changed",
    listedEvent,
    {
      ...listedEvent,
      subject: { type: "comment", id: "c2" },
      data: { object: { id: "c2", body: "Another comment." } },
    },
    ["$.subject.id", "$.object", "$.body"],
  ],
  [
    "a hand-off delivery to another delegate differs at the delegate",
    delegated,
    {
      ...delegated,
      data: { delegate: { current: { id: "a2" } }, handoff: { id: "n1" } },
    },
    ["$.delegate"],
  ],
  [
    "a hand-off delivery with the right note id and another note text differs at the note's body",
    noted,
    {
      ...noted,
      data: { ...noted.data, handoff: { id: "n1", body: "Another note." } },
    },
    ["$.handoffBody"],
  ],
])("%s", (_title, listed, delivered, paths) => {
  expect(
    deliveredEventDifferences(listed, delivered).map(({ path }) => path),
  ).toEqual(paths);
});
