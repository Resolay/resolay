import {
  ActivityStatus,
  ActorId,
  Handle,
  Notification,
  NotificationId,
  OutcomeNotice,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  canReadAllNotices,
  combineBadge,
  everyItemHasATab,
  firstWakeAt,
  type InboxCommand,
  inboxCommandOf,
  inboxSentence,
  isLatestUndo,
  type KeyPress,
  localDateTimeInput,
  mergeInbox,
  newestShownId,
  noticeSentence,
  noticeTabOf,
  snoozeChoices,
  snoozeChoiceTime,
  unreadBadgeOf,
  unreadCountOf,
} from "./inbox.ts";

function press(code: string, modifiers: Partial<KeyPress> = {}): KeyPress {
  return {
    code,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    repeat: false,
    target: null,
    ...modifiers,
  };
}

function inside(selector: string): EventTarget {
  return Object.assign(new EventTarget(), {
    closest: (selectors: string) =>
      selectors.split(",").some((each) => each.trim() === selector) ? {} : null,
  });
}

describe("inboxCommandOf", () => {
  test.each<[string, Partial<KeyPress>, InboxCommand]>([
    ["KeyU", {}, "toggleRead"],
    ["KeyU", { altKey: true }, "readAll"],
    ["KeyH", {}, "snooze"],
    ["Backspace", {}, "archive"],
    ["Backspace", { shiftKey: true }, "archiveRead"],
  ])("%s with %o runs %s", (code, modifiers, command) => {
    expect(inboxCommandOf(press(code, modifiers))).toBe(command);
  });

  test("Alt+U reads the key's position, so the dead key that Option+U types on macOS still reads all", () => {
    const optionU = { ...press("KeyU", { altKey: true }), key: "Dead" };
    expect(inboxCommandOf(optionU)).toBe("readAll");
  });

  test.each<[string, string, Partial<KeyPress>]>([
    ["the browser's", "KeyU", { metaKey: true }],
    ["the browser's", "KeyU", { ctrlKey: true }],
    ["the browser's", "KeyU", { ctrlKey: true, altKey: true }],
    ["the browser's", "KeyH", { metaKey: true }],
    ["the browser's", "Backspace", { metaKey: true }],
    ["the browser's", "Backspace", { ctrlKey: true, shiftKey: true }],
    ["unused", "KeyU", { shiftKey: true }],
    ["unused", "KeyH", { altKey: true }],
    ["unused", "Backspace", { altKey: true }],
    ["unused", "KeyJ", {}],
    ["unused", "Enter", {}],
    ["held, so acts once", "KeyU", { repeat: true }],
    ["held, so never archives row after row", "Backspace", { repeat: true }],
  ])("a %s key press is no command: %s %o", (_, code, modifiers) => {
    expect(inboxCommandOf(press(code, modifiers))).toBeNull();
  });

  test.each([
    "input",
    "textarea",
    "select",
    '[contenteditable="true"]',
    '[role="menu"]',
    '[role="dialog"]',
  ])("keys typed inside %s are left to it", (owner) => {
    for (const code of ["KeyU", "KeyH", "Backspace"]) {
      expect(inboxCommandOf(press(code, { target: inside(owner) }))).toBeNull();
    }
  });

  test("keys pressed on a row are inbox commands", () => {
    expect(
      inboxCommandOf(press("KeyU", { target: inside("[data-row]") })),
    ).toBe("toggleRead");
  });
});

describe("snoozeChoices", () => {
  function until(now: Date, label: string): Date {
    const choice = snoozeChoices(now).find((each) => each.label === label);
    if (choice === undefined) throw new Error(`No choice named ${label}`);
    return choice.until;
  }

  test("1 hour is sixty minutes from now", () => {
    const now = new Date(2026, 11, 9, 15, 30);
    expect(until(now, "1 hour").getTime() - now.getTime()).toBe(3_600_000);
  });

  test.each([
    ["Tomorrow", "afternoon", "2026-12-09T15:30", "2026-12-10T09:00"],
    ["Tomorrow", "before nine", "2026-12-09T07:00", "2026-12-10T09:00"],
    ["Tomorrow", "end of a month", "2026-11-30T18:00", "2026-12-01T09:00"],
    ["Tomorrow", "end of a year", "2026-12-31T18:00", "2027-01-01T09:00"],
    ["Next week", "Monday", "2026-12-07T15:30", "2026-12-14T09:00"],
    ["Next week", "Monday before nine", "2026-12-07T08:00", "2026-12-14T09:00"],
    ["Next week", "Tuesday", "2026-12-08T15:30", "2026-12-14T09:00"],
    ["Next week", "Wednesday", "2026-12-09T15:30", "2026-12-14T09:00"],
    ["Next week", "Thursday", "2026-12-10T15:30", "2026-12-14T09:00"],
    ["Next week", "Friday", "2026-12-11T15:30", "2026-12-14T09:00"],
    ["Next week", "Saturday", "2026-12-12T15:30", "2026-12-14T09:00"],
    ["Next week", "Sunday", "2026-12-13T15:30", "2026-12-14T09:00"],
    ["Next week", "end of a month", "2026-11-30T18:00", "2026-12-07T09:00"],
    ["Next week", "end of a year", "2026-12-31T18:00", "2027-01-04T09:00"],
  ])("%s from %s, at %s, is %s", (label, _, now, then) => {
    expect(until(new Date(now), label)).toEqual(new Date(then));
  });

  test("offers Later today when three hours from now is at or before 18:00, and omits it after 15:00", () => {
    const morning = new Date(2026, 11, 9, 7, 0);
    expect(snoozeChoices(morning).map((each) => each.label)).toEqual([
      "1 hour",
      "Later today",
      "Tomorrow",
      "Next week",
    ]);
    expect(until(morning, "Later today")).toEqual(new Date(2026, 11, 9, 10, 0));

    const cutoff = new Date(2026, 11, 9, 15, 0);
    expect(snoozeChoices(cutoff).map((each) => each.label)).toEqual([
      "1 hour",
      "Later today",
      "Tomorrow",
      "Next week",
    ]);
    expect(until(cutoff, "Later today")).toEqual(new Date(2026, 11, 9, 18, 0));

    expect(
      snoozeChoices(new Date(2026, 11, 9, 15, 1)).map((each) => each.label),
    ).toEqual(["1 hour", "Tomorrow", "Next week"]);
  });

  test("formats snooze times and local datetime-local bounds", () => {
    const morning = new Date(2026, 11, 9, 7, 5);
    expect(localDateTimeInput(morning)).toBe("2026-12-09T07:05");
    const sameDay = snoozeChoiceTime(new Date(2026, 11, 9, 10, 0), morning);
    const nextDay = snoozeChoiceTime(new Date(2026, 11, 10, 9, 0), morning);
    expect(sameDay).toMatch(/10:00/);
    expect(nextDay).toMatch(/9:00/);
    expect(nextDay.length).toBeGreaterThan(sameDay.length);
  });
});

describe("newestShownId", () => {
  const id = (n: number) =>
    NotificationId.parse(
      `0190f6a0-0000-7000-8000-0000000009${String(n).padStart(2, "0")}`,
    );

  test("names the first item, because the server lists the newest event first, which creation time does not always order", () => {
    expect(newestShownId([{ id: id(2) }, { id: id(9) }, { id: id(1) }])).toBe(
      id(2),
    );
  });

  test("names nothing when nothing is shown", () => {
    expect(newestShownId([])).toBeNull();
  });
});

describe("unreadBadgeOf", () => {
  const rows = (count: number) => Array.from({ length: count }, () => ({}));

  test.each([
    [0, null, null],
    [1, null, "1"],
    [99, null, "99"],
    [100, null, "99+"],
    [5, "next", "99+"],
  ])("%i unread, next page %s, shows %s", (count, nextCursor, badge) => {
    expect(unreadBadgeOf({ data: rows(count), nextCursor })).toBe(badge);
  });
});

describe("the tabs of the Inbox", () => {
  const unread = { readAt: null, snoozedUntilAt: null };
  const at = "2026-12-09T00:00:00Z";

  test("a tab counts its own unread groups, and neither read nor snoozed ones", () => {
    const items = [
      { ...unread, inboxTab: "priority" as const },
      { ...unread, inboxTab: "other" as const },
      { ...unread, inboxTab: "other" as const },
      { ...unread, inboxTab: "other" as const, readAt: at },
      { ...unread, inboxTab: "other" as const, snoozedUntilAt: at },
    ];
    expect(unreadCountOf("priority", items)).toBe("1");
    expect(unreadCountOf("other", items)).toBe("2");
    expect(unreadCountOf(undefined, items)).toBe("3");
  });

  test("a tab shows 99+ from 100 unread groups, and no count without any", () => {
    const items = Array(100).fill({ ...unread, inboxTab: "other" });
    expect(unreadCountOf("other", items.slice(1))).toBe("99");
    expect(unreadCountOf("other", items)).toBe("99+");
    expect(unreadCountOf("priority", items)).toBeNull();
  });

  test("a list with one group of an older answer has no tabs", () => {
    expect(everyItemHasATab([{ inboxTab: "other" }])).toBe(true);
    expect(everyItemHasATab([{ inboxTab: "other" }, {}])).toBe(false);
  });
});

describe("firstWakeAt", () => {
  test("is the earliest snooze end among the loaded groups, so the list reloads when a hidden group wakes", () => {
    expect(
      firstWakeAt([
        { snoozedUntilAt: null },
        { snoozedUntilAt: "2026-12-08T09:00:00.000Z" },
        { snoozedUntilAt: "2026-12-07T15:00:00.000Z" },
      ]),
    ).toBe(Date.parse("2026-12-07T15:00:00.000Z"));
  });

  test("is null when no group is snoozed", () => {
    expect(firstWakeAt([{ snoozedUntilAt: null }])).toBeNull();
  });
});

describe("inboxSentence", () => {
  const actor = {
    id: ActorId.parse("0190f6a0-0000-7000-8000-00000000000a"),
    kind: "human" as const,
    handle: Handle.parse("ada"),
    displayName: "Ada Admin",
  };

  const relay = { ...actor, displayName: "Relay" };
  const beacon = { ...actor, displayName: "Beacon" };
  const pr7 = {
    url: "https://github.com/acme/web/pull/7",
    repository: "acme/web",
    number: 7,
  };
  const pr128 = {
    ...pr7,
    url: "https://github.com/acme/web/pull/128",
    number: 128,
  };
  const review = ActivityStatus.parse({
    id: "0190f6a0-0000-7000-8000-00000000000b",
    name: "In Review",
    type: "started",
    color: "#4170e9",
  });
  const done = { ...review, name: "Done", type: "completed" as const };
  const server = { actor: null };
  const moved = { ...server, type: "taskStatusChanged" } as const;
  const returned = { actor: relay, type: "taskReturnedToYou" } as const;
  const delegated = { actor: relay, type: "taskDelegatedToYou" } as const;
  const changed = { actor: beacon, type: "taskStatusChanged" } as const;
  const completed = { task: { statusType: "completed" } } as const;
  const canceled = { task: { statusType: "canceled" } } as const;
  const started = { task: { statusType: "started" } } as const;

  test.each<[string, Parameters<typeof inboxSentence>[0]]>([
    ["Ada Admin assigned you", { actor, type: "taskAssignedToYou" }],
    [
      "Ada Admin mentioned you in a comment",
      { actor, type: "taskCommentMention" },
    ],
    ["Resolay unblocked it", { ...server, type: "taskUnblocked" }],
    [
      "acme/web#7 was approved",
      { ...server, type: "pullRequestApproved", pullRequest: pr7 },
    ],
    [
      "Changes were requested on acme/web#7",
      { ...server, type: "pullRequestChangesRequested", pullRequest: pr7 },
    ],
    [
      "acme/web#7 was merged",
      { ...server, type: "pullRequestMerged", pullRequest: pr7 },
    ],
    [
      "acme/web#7 was closed",
      { ...server, type: "pullRequestClosed", pullRequest: pr7 },
    ],
    [
      "Checks failed on acme/web#7",
      { ...server, type: "pullRequestChecksFailed", pullRequest: pr7 },
    ],
    [
      "Resolay moved it to In Review · acme/web#128",
      { ...moved, pullRequest: pr128, status: review },
    ],
    [
      "Resolay changed the status · acme/web#128",
      { ...moved, pullRequest: pr128, status: null },
    ],
    ["Resolay changed the status", moved],
    ["Beacon changed the status · now completed", { ...changed, ...completed }],
    ["Beacon changed the status · now canceled", { ...changed, ...canceled }],
    ["Beacon changed the status", { ...changed, ...started }],
    [
      "Resolay moved it to Done · acme/web#128 · now completed",
      {
        ...moved,
        ...completed,
        pullRequest: pr128,
        status: done,
      },
    ],
    [
      "Relay handed it back to you · now completed",
      { ...returned, ...completed },
    ],
    [
      "Relay handed it back to you · now canceled",
      { ...returned, ...canceled },
    ],
    ["Relay handed it back to you", { ...returned, ...started }],
    [
      "Relay delegated it to you · now completed",
      { ...delegated, ...completed },
    ],
    ["Relay delegated it to you · now canceled", { ...delegated, ...canceled }],
    [
      "Relay delegated it to you",
      { ...delegated, task: { statusType: "unstarted" } },
    ],
    [
      "Relay commented · now completed",
      { actor: relay, type: "taskNewComment", ...completed },
    ],
    [
      "Relay mentioned you in a comment · now canceled",
      { actor: relay, type: "taskCommentMention", ...canceled },
    ],
    [
      "Relay assigned you · now completed",
      { actor: relay, type: "taskAssignedToYou", ...completed },
    ],
  ])("says %s", (sentence, notification) => {
    expect(inboxSentence(notification)).toBe(sentence);
  });
});

describe("project update notices in the Inbox", () => {
  const uuid = (n: number) =>
    `0190f6a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
  const author = {
    id: ActorId.parse(uuid(10)),
    kind: "human" as const,
    handle: Handle.parse("ada"),
    displayName: "Ada Admin",
  };
  const taskAt = (n: number, createdAt: string) =>
    Notification.parse({
      id: uuid(n),
      type: "taskAssignedToYou",
      category: "assignments",
      inboxTab: "priority",
      createdAt,
      readAt: null,
      snoozedUntilAt: null,
      archivedAt: null,
      emailedAt: null,
      actor: author,
      comment: null,
      pullRequest: null,
      task: {
        id: uuid(100 + n),
        identifier: `ENG-${n}`,
        title: `Task ${n}`,
        priority: 0,
        statusType: "unstarted",
        holderId: null,
        isBlocked: false,
        parentId: null,
        projectId: uuid(99),
        teamId: uuid(99),
        assigneeId: null,
        delegateId: null,
      },
    });
  const noticeAt = (
    n: number,
    createdAt: string,
    kind: "mention" | "posted" = "mention",
    readAt: string | null = null,
  ) =>
    OutcomeNotice.parse({
      id: uuid(200 + n),
      kind,
      createdAt,
      readAt,
      archivedAt: null,
      outcome: { id: uuid(300 + n), name: `Project ${n}` },
      update: {
        id: uuid(400 + n),
        health: "atRisk",
        author,
        excerpt: `Excerpt ${n}`,
        text: `Excerpt ${n}`,
      },
    });

  test("maps mention to priority and posted to other, and formats sentences", () => {
    expect(noticeTabOf({ kind: "mention" })).toBe("priority");
    expect(noticeTabOf({ kind: "posted" })).toBe("other");
    expect(noticeSentence(noticeAt(1, "2026-12-09T10:00:00Z", "mention"))).toBe(
      "Ada Admin mentioned you in an update",
    );
    expect(noticeSentence(noticeAt(1, "2026-12-09T10:00:00Z", "posted"))).toBe(
      "Ada Admin posted an update",
    );
    expect(
      noticeSentence({
        kind: "posted",
        update: { ...noticeAt(1, "2026-12-09T10:00:00Z").update, author: null },
      }),
    ).toBe("Resolay posted an update");
  });

  test("merges tasks and notices newest first and holds back older notices while more task pages exist", () => {
    const tNew = taskAt(1, "2026-12-09T12:00:00Z");
    const tOld = taskAt(2, "2026-12-09T10:00:00Z");
    const nMid = noticeAt(1, "2026-12-09T11:00:00Z");
    const nOlder = noticeAt(2, "2026-12-09T09:00:00Z");

    expect(
      mergeInbox([tNew, tOld], [nMid, nOlder], true).map((e) => e.item.id),
    ).toEqual([tNew.id, nMid.id, tOld.id]);

    expect(
      mergeInbox([tNew, tOld], [nMid, nOlder], false).map((e) => e.item.id),
    ).toEqual([tNew.id, nMid.id, tOld.id, nOlder.id]);

    expect(mergeInbox([], [nMid, nOlder], true).map((e) => e.item.id)).toEqual([
      nMid.id,
      nOlder.id,
    ]);
  });

  test("combines badge counts and tab unread counts with notices", () => {
    expect(combineBadge(null, 0)).toBeNull();
    expect(combineBadge(null, 2)).toBe("2");
    expect(combineBadge("98", 2)).toBe("99+");
    expect(combineBadge("99+", 1)).toBe("99+");

    const m = noticeAt(1, "2026-12-09T10:00:00Z", "mention");
    const p = noticeAt(2, "2026-12-09T09:00:00Z", "posted");
    const pRead = noticeAt(
      3,
      "2026-12-09T08:00:00Z",
      "posted",
      "2026-12-09T08:05:00Z",
    );
    expect(unreadCountOf("priority", [], [m, p, pRead])).toBe("1");
    expect(unreadCountOf("other", [], [m, p, pRead])).toBe("1");
    expect(unreadCountOf(undefined, [], [m, p, pRead])).toBe("2");
  });

  test("canReadAllNotices refuses batch read-all when an unread notice in the other tab is at or before through", () => {
    const m = noticeAt(1, "2026-12-09T11:00:00Z", "mention");
    const pOld = noticeAt(2, "2026-12-09T10:00:00Z", "posted");
    const pNew = noticeAt(3, "2026-12-09T12:00:00Z", "posted");
    const pRead = noticeAt(
      4,
      "2026-12-09T09:00:00Z",
      "posted",
      "2026-12-09T09:05:00Z",
    );
    expect(canReadAllNotices(undefined, [m, pOld], m)).toBe(true);
    expect(canReadAllNotices("priority", [m, pOld], m)).toBe(false);
    expect(canReadAllNotices("priority", [m, pNew, pRead], m)).toBe(true);
  });
});

describe("isLatestUndo", () => {
  test("hides an earlier undo only for a newer marked Inbox action, unless refused or already undone", () => {
    const snooze = { waiting: undefined as "pending" | "refused" | undefined };
    const archive = {
      waiting: "pending" as "pending" | "refused" | undefined,
      replaces: true,
    };
    const silentTaskChange = { waiting: undefined };
    expect(isLatestUndo([snooze], snooze)).toBe(true);
    expect(isLatestUndo([snooze, silentTaskChange], snooze)).toBe(true);
    expect(isLatestUndo([snooze, archive], snooze)).toBe(false);
    expect(
      isLatestUndo(
        [snooze, { waiting: "pending", sent: true, replaces: true }],
        snooze,
      ),
    ).toBe(false);
    expect(isLatestUndo([snooze, archive], archive)).toBe(true);
    expect(
      isLatestUndo([snooze, { waiting: "refused", replaces: true }], snooze),
    ).toBe(true);
    expect(isLatestUndo([snooze, { sent: true, replaces: true }], snooze)).toBe(
      true,
    );
    expect(isLatestUndo([], snooze)).toBe(false);
  });
});
