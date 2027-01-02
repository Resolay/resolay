import {
  ActorId,
  ActorSummary,
  Handle,
  ListedTask,
  OutcomeId,
  type Priority,
  ProjectId,
  ProjectMember,
  Status,
  type StatusType,
} from "@resolay/schema";
import { expect, test } from "vitest";
import type { Ordering } from "./display-options.ts";
import {
  cardDropWrite,
  groupByProject,
  groupRows,
  identifierWidth,
  inDisplayOrder,
  inTeamView,
  mergeInSortOrder,
  type TaskGroup,
  taskRows,
  uniqueById,
  waitingFirst,
  withoutEmptyGroups,
} from "./task-list.ts";
import { rowsInPicture } from "./ui/use-row-navigation.ts";

const me = ActorId.parse("0190f6a0-0000-7000-8000-00000000000a");
const teammate = ActorId.parse("0190f6a0-0000-7000-8000-00000000000b");
const engineering = ProjectId.parse("0190f6a0-0000-7000-8000-0000000000e1");
const at = "2026-12-06T10:00:00.000Z";
const utcDay = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeZone: "UTC",
});

function status(n: number, type: StatusType, name: string): Status {
  return Status.parse({
    id: `0190f6a0-0000-7000-8000-0000000005${String(n).padStart(2, "0")}`,
    projectId: engineering,
    name,
    type,
    color: "#5e6ad2",
    position: n,
  });
}

const backlog = status(0, "backlog", "Backlog");
const todo = status(1, "unstarted", "Todo");
const inProgress = status(2, "started", "In Progress");
const review = status(3, "started", "In Review");
const done = status(4, "completed", "Done");
const statuses = [review, done, backlog, todo, inProgress];

function task(
  n: number,
  on: Status,
  holding: { assigneeId: ActorId | null; delegateId: ActorId | null },
  listed: {
    priority?: Priority;
    myActivityAt?: string;
    createdAt?: string;
    updatedAt?: string;
    holderSince?: string;
    statusSince?: string;
    isWaiting?: boolean;
    completedAt?: string | null;
    canceledAt?: string | null;
  } = {},
): ListedTask {
  return ListedTask.parse({
    id: `0190f6a0-0000-7000-8000-0000000007${String(n).padStart(2, "0")}`,
    identifier: `ENG-${n}`,
    projectId: on.projectId,
    number: n,
    title: `Task ${n}`,
    description: "",
    statusId: on.id,
    priority: 0,
    ...holding,
    parentId: null,
    labelIds: [],
    dueOn: null,
    holderId: holding.delegateId ?? holding.assigneeId,
    creatorId: me,
    isBlocked: false,
    childCounts: {
      triage: 0,
      backlog: 0,
      unstarted: 0,
      started: 0,
      completed: 0,
      canceled: 0,
    },
    version: 1,
    createdAt: at,
    updatedAt: at,
    completedAt: null,
    canceledAt: null,
    archivedAt: null,
    ...listed,
  });
}

const mine = { assigneeId: me, delegateId: null };
const handedToMe = { assigneeId: teammate, delegateId: me };
const theirs = { assigneeId: teammate, delegateId: null };

function shown<Row extends { task: ListedTask }>(groups: TaskGroup<Row>[]) {
  return groups.map(({ heading, rows }) => ({
    heading:
      heading === null
        ? null
        : heading.kind === "status"
          ? heading.status.name
          : heading.label,
    rows: rows.map((row) => row.task.identifier),
  }));
}

function rowsOf(tasks: ListedTask[], known = statuses) {
  return taskRows(tasks, known, me);
}

const handedOn = { assigneeId: me, delegateId: teammate };

test("available rows follow the held order across moves, arrivals and departures", () => {
  const grouped = (tasks: ListedTask[]) =>
    groupRows(rowsOf(tasks), "status", { statuses, activityDate: utcDay });
  const left = task(1, todo, mine);
  const moved = task(2, todo, mine);
  const stayed = task(3, todo, mine);
  const arrived = task(4, todo, mine);
  const picture = grouped([left, moved, stayed]);
  const latest = grouped([
    arrived,
    stayed,
    { ...moved, statusId: inProgress.id },
  ]);
  const [groups, departed] = rowsInPicture(picture, latest);
  const todoRows = (set: typeof picture) =>
    set.find(({ key }) => key === todo.id)?.rows.map(({ task }) => task);
  expect(todoRows(picture)).toEqual([left, moved, stayed]);
  expect(todoRows(groups)).toEqual([
    { ...moved, statusId: inProgress.id },
    stayed,
  ]);
  expect([left, moved, stayed].filter(({ id }) => departed(id))).toEqual([
    left,
  ]);
});

test("identifier width uses the longest rendered identifier across groups, or zero for an empty list", () => {
  const row = (identifier: string) => ({ task: { identifier } });
  const longest = "ABCDEFGHIJ-123456789";
  const group = (...identifiers: string[]) => ({ rows: identifiers.map(row) });
  expect(identifierWidth([])).toBe(0);
  expect(identifierWidth([{ rows: [row("AB-1"), row("AB-12")] }])).toBe(5);
  expect(
    identifierWidth([
      { rows: [row("AB-1")] },
      { rows: [row("ABCDEFGHIJ-123456789")] },
    ]),
  ).toBe(20);
  expect(identifierWidth([group(longest), group("AB-1")])).toBe(20);
  expect(identifierWidth([group("AB-1", longest, "AB-12")])).toBe(20);
});

test.each([
  [true, handedToMe],
  [false, handedOn],
  [false, mine],
  [false, theirs],
])("a row says %s to being delegated to the viewer for %j", (toMe, holding) => {
  expect(rowsOf([task(1, todo, holding)])).toMatchObject([
    { delegatedToMe: toMe },
  ]);
});

test("each row offers the statuses of its own project in position order, for its status picker", () => {
  const elsewhere = Status.parse({
    ...todo,
    id: "0190f6a0-0000-7000-8000-000000000599",
    projectId: "0190f6a0-0000-7000-8000-0000000000e2",
  });
  expect(
    rowsOf([task(1, todo, mine)], [...statuses, elsewhere]).map((row) =>
      row.statusChoices.map((status) => status.name),
    ),
  ).toEqual([["Backlog", "Todo", "In Progress", "In Review", "Done"]]);
});

const context = { statuses, activityDate: utcDay };

test("status groups follow the project's status positions and keep every status, so a board shows empty columns and a list leaves them out", () => {
  const groups = groupRows(
    rowsOf([task(1, todo, mine), task(2, review, theirs)]),
    "status",
    context,
  );
  expect(shown(groups)).toEqual([
    { heading: "Backlog", rows: [] },
    { heading: "Todo", rows: ["ENG-1"] },
    { heading: "In Progress", rows: [] },
    { heading: "In Review", rows: ["ENG-2"] },
    { heading: "Done", rows: [] },
  ]);
  expect(shown(withoutEmptyGroups(groups))).toEqual([
    { heading: "Todo", rows: ["ENG-1"] },
    { heading: "In Review", rows: ["ENG-2"] },
  ]);
});

test("priority groups run urgent, high, medium, low, then no priority, keeping the given order inside each", () => {
  const groups = groupRows(
    rowsOf([
      task(1, todo, mine, { priority: 4 }),
      task(2, todo, mine),
      task(3, todo, mine, { priority: 1 }),
      task(4, todo, mine, { priority: 4 }),
    ]),
    "priority",
    context,
  );
  expect(shown(groups)).toEqual([
    { heading: "Urgent", rows: ["ENG-3"] },
    { heading: "High", rows: [] },
    { heading: "Medium", rows: [] },
    { heading: "Low", rows: ["ENG-1", "ENG-4"] },
    { heading: "No priority", rows: ["ENG-2"] },
  ]);
});

test("project groups run by name, keep two projects of one name apart, and end with no project", () => {
  const [beacon, twin, anchor, unnamed] = ["a", "b", "c", "d"].map((end) =>
    OutcomeId.parse(`0190f6a0-0000-7000-8000-00000000000${end}`),
  );
  const rows = [twin, null, beacon, unnamed, anchor, twin].map(
    (outcomeId = null, at) => ({ ...task(at + 1, todo, mine), outcomeId }),
  );
  const names = new Map([
    [`${beacon}`, "Beacon"],
    [`${twin}`, "Beacon"],
    [`${anchor}`, "Anchor"],
  ]);
  expect(shown(groupByProject(rowsOf(rows), names))).toEqual([
    { heading: "Anchor", rows: ["ENG-5"] },
    { heading: "Beacon", rows: ["ENG-3"] },
    { heading: "Beacon", rows: ["ENG-1", "ENG-6"] },
    { heading: "Project", rows: ["ENG-4"] },
    { heading: "No project", rows: ["ENG-2"] },
  ]);
});

test("status type groups put work in progress first and completed work last, keeping the server's order inside a group", () => {
  const groups = withoutEmptyGroups(
    groupRows(
      rowsOf([
        task(1, backlog, mine),
        task(6, done, mine),
        task(2, review, handedToMe),
        task(3, todo, mine),
        task(4, inProgress, mine),
      ]),
      "statusType",
      context,
    ),
  );
  expect(shown(groups)).toEqual([
    { heading: "In Progress", rows: ["ENG-2", "ENG-4"] },
    { heading: "Todo", rows: ["ENG-3"] },
    { heading: "Backlog", rows: ["ENG-1"] },
    { heading: "Done", rows: ["ENG-6"] },
  ]);
});

test("status type headings use the same case as default status names", () => {
  expect(shown(groupRows([], "statusType", context))).toEqual([
    { heading: "In Progress", rows: [] },
    { heading: "Todo", rows: [] },
    { heading: "Triage", rows: [] },
    { heading: "Backlog", rows: [] },
    { heading: "Done", rows: [] },
    { heading: "Canceled", rows: [] },
    { heading: "Other", rows: [] },
  ]);
});

test("a task whose status is not loaded still shows, in its own group", () => {
  const groups = withoutEmptyGroups(
    groupRows(rowsOf([task(5, todo, mine)], []), "statusType", context),
  );
  expect(groups).toMatchObject([
    {
      heading: { label: "Other" },
      rows: [{ status: null }],
    },
  ]);
});

test("with no tasks a list has no groups under any grouping, so it shows its empty state", () => {
  for (const grouping of [
    "status",
    "statusType",
    "priority",
    "activityDate",
  ] as const) {
    expect(withoutEmptyGroups(groupRows([], grouping, context))).toEqual([]);
  }
});

test("without grouping, the tasks form one list with no heading, in the server's order", () => {
  const groups = groupRows(
    rowsOf([task(2, todo, theirs), task(1, backlog, mine)]),
    "none",
    context,
  );
  expect(shown(groups)).toEqual([{ heading: null, rows: ["ENG-2", "ENG-1"] }]);
});

test("activity groups are calendar days of the person's latest action in their time zone, newest day first, whatever the order of the tasks", () => {
  const tokyoDay = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeZone: "Asia/Tokyo",
  });
  const tasks = [
    task(1, todo, mine, { myActivityAt: "2026-12-06T10:00:00.000Z" }),
    task(3, todo, theirs, { myActivityAt: "2026-12-07T02:00:00.000Z" }),
    task(2, todo, theirs, { myActivityAt: "2026-12-06T16:30:00.000Z" }),
  ];

  const groups = groupRows(rowsOf(tasks), "activityDate", {
    statuses,
    activityDate: tokyoDay,
  });

  expect(shown(groups)).toEqual([
    { heading: "Dec 7, 2026", rows: ["ENG-3", "ENG-2"] },
    { heading: "Dec 6, 2026", rows: ["ENG-1"] },
  ]);
});

test("the assignee and delegate lists merge into one list without repeats, urgent first and no priority last, ties by task ID as the server sorts", () => {
  const assigned = [
    task(4, todo, mine, { priority: 1 }),
    task(1, todo, mine, { priority: 3 }),
    task(2, todo, mine),
  ];
  const delegated = [
    task(3, todo, handedToMe, { priority: 1 }),
    task(4, todo, mine, { priority: 1 }),
    task(5, todo, handedToMe, { priority: 4 }),
  ];

  expect(
    mergeInSortOrder([assigned, delegated], "priority").map(
      (merged) => merged.identifier,
    ),
  ).toEqual(["ENG-3", "ENG-4", "ENG-1", "ENG-5", "ENG-2"]);
});

test("lists merged in a descending order put the latest first and break ties by descending task ID, as the server does", () => {
  const later = "2026-12-07T10:00:00.000Z";
  const assigned = [task(1, todo, mine), task(2, todo, mine)];
  const delegated = [task(3, todo, handedToMe, { updatedAt: later })];

  expect(
    mergeInSortOrder([assigned, delegated], "-updatedAt").map(
      (merged) => merged.identifier,
    ),
  ).toEqual(["ENG-3", "ENG-2", "ENG-1"]);
});

test("lists merged by the time with the holder put the longest first, as the server does", () => {
  const since = (day: number) => ({
    holderSince: `2026-12-0${day}T10:00:00.000Z`,
  });
  const assigned = [
    task(1, todo, mine, since(3)),
    task(2, todo, mine, since(1)),
  ];
  const delegated = [task(3, todo, handedToMe, since(2))];
  const order = (sort: "holderSince" | "-holderSince") =>
    mergeInSortOrder([assigned, delegated], sort).map(
      (merged) => merged.identifier,
    );

  expect(order("holderSince")).toEqual(["ENG-2", "ENG-3", "ENG-1"]);
  expect(order("-holderSince")).toEqual(["ENG-1", "ENG-3", "ENG-2"]);
});

test("reversing each list ordering puts that ordering's other end first", () => {
  const later = "2026-12-07T10:00:00.000Z";
  const tasks = [
    task(1, todo, mine, { priority: 1, updatedAt: later, myActivityAt: at }),
    task(2, todo, mine, { createdAt: later, myActivityAt: later }),
  ];
  const firstIn = (viewOrdering: Ordering) =>
    inDisplayOrder(tasks, {
      viewOrdering,
      orderReversed: true,
      orderByTimeInStatus: false,
      orderByRecentlyFinished: false,
    })[0]?.number;
  expect([
    firstIn("priority"),
    firstIn("dateUpdated"),
    firstIn("dateCreated"),
    firstIn("dateMyActivity"),
  ]).toEqual([2, 2, 1, 1]);
});

test("time in status puts the longest first and a task without the time last, and the other orderings stay as loaded", () => {
  const since = (day: number) => ({
    statusSince: `2026-12-0${day}T10:00:00.000Z`,
  });
  const tasks = [
    task(1, todo, mine),
    task(2, todo, mine, since(3)),
    task(3, todo, mine, since(1)),
  ];
  const order = (orderByTimeInStatus: boolean, orderReversed = false) =>
    inDisplayOrder(tasks, {
      viewOrdering: "priority",
      orderReversed,
      orderByTimeInStatus,
      orderByRecentlyFinished: false,
    }).map(({ identifier }) => identifier);
  expect(order(true)).toEqual(["ENG-3", "ENG-2", "ENG-1"]);
  expect(order(true, true)).toEqual(["ENG-2", "ENG-3", "ENG-1"]);
  expect(order(false)).toEqual(["ENG-1", "ENG-2", "ENG-3"]);
});

test("recently finished puts completed and canceled tasks newest first, unfinished last, with ID as tie-breaker", () => {
  const tasks = [
    task(1, todo, mine),
    task(2, todo, mine, { completedAt: "2026-12-01T10:00:00.000Z" }),
    task(3, todo, mine, { canceledAt: "2026-12-03T10:00:00.000Z" }),
    task(4, todo, mine, { completedAt: "2026-12-03T10:00:00.000Z" }),
    task(5, todo, mine),
  ];
  expect(
    inDisplayOrder(tasks, {
      viewOrdering: "priority",
      orderByTimeInStatus: false,
      orderByRecentlyFinished: true,
    }).map(({ identifier }) => identifier),
  ).toEqual(["ENG-4", "ENG-3", "ENG-2", "ENG-5", "ENG-1"]);
  expect(
    inDisplayOrder(tasks, {
      viewOrdering: "priority",
      orderReversed: true,
      orderByTimeInStatus: false,
      orderByRecentlyFinished: true,
    }).map(({ identifier }) => identifier),
  ).toEqual(["ENG-2", "ENG-3", "ENG-4", "ENG-1", "ENG-5"]);
});

const waitsSince = (day: number) => ({
  isWaiting: true,
  holderSince: `2026-12-0${day}T10:00:00.000Z`,
});

test.each([
  "status",
  "statusType",
  "priority",
  "activityDate",
  "none",
] as const)(
  "the tasks that wait for the person come first, the oldest first, and only once when grouped by %s",
  (grouping) => {
    const rows = rowsOf([
      task(1, todo, mine, { ...waitsSince(3), priority: 1 }),
      task(2, todo, mine, { isWaiting: false, holderSince: at }),
      task(3, inProgress, handedToMe, { ...waitsSince(1), priority: 4 }),
      task(4, inProgress, handedOn, waitsSince(1)),
      task(5, todo, mine, waitsSince(2)),
    ]);
    const [first, ...others] = waitingFirst(rows, me, (some) =>
      groupRows(some, grouping, context),
    );
    expect(first).toMatchObject({
      heading: { label: "Waiting for you", oldest: waitsSince(1).holderSince },
      rows: [3, 5, 1].map((n) => ({ task: { number: n } })),
    });
    const below = others.flatMap((group) => group.rows);
    expect(below.map(({ task }) => task.number).sort()).toEqual([2, 4]);
  },
);

test("a snoozed task stays in the group that waits, at its end, and neither the count nor the oldest time names it", () => {
  const rows = rowsOf([1, 2, 3].map((n) => task(n, todo, mine, waitsSince(n))));
  const until = "2026-12-28T09:00:00.000Z";
  const groupOf = (...numbers: number[]) =>
    waitingFirst(
      rows,
      me,
      () => [],
      false,
      new Map(
        rows.map(({ task: { id, number } }) => [
          id,
          numbers.includes(number) ? until : "",
        ]),
      ),
    )[0];
  expect(groupOf(1)).toMatchObject({
    heading: { oldest: waitsSince(2).holderSince },
    count: 2,
    rows: [2, 3, 1].map((n) => ({ task: { number: n } })),
  });
  expect(groupOf(1)?.rows.at(-1)).toMatchObject({ snoozedUntil: until });
  expect(groupOf(1, 2, 3)).toMatchObject({
    heading: { oldest: undefined },
    count: 0,
    rows: [1, 2, 3].map((n) => ({ task: { number: n } })),
  });
});

test("with nothing waiting, and with an answer without the fields, there is no group for it", () => {
  const rows = rowsOf([
    task(1, todo, mine),
    task(2, inProgress, handedOn, waitsSince(1)),
  ]);
  const group = (some: typeof rows) => groupRows(some, "statusType", context);
  expect(waitingFirst(rows, me, group)).toEqual(group(rows));
});

test("a task listed twice across pages is kept once, where it first appeared", () => {
  const first = task(1, todo, mine);
  expect(
    uniqueById([first, task(2, todo, mine), { ...first, title: "again" }]),
  ).toEqual([first, task(2, todo, mine)]);
});

test("the active view holds the statuses to do and in progress, the backlog view triage and backlog, and the view of all tasks every status", () => {
  const triage = status(5, "triage", "Triage");
  const canceled = status(6, "canceled", "Canceled");
  const every = [...statuses, triage, canceled];
  const unheld = { assigneeId: null, delegateId: null };
  const tasks = every.map((on, index) => task(index + 1, on, unheld));
  const namesIn = (viewType: Parameters<typeof inTeamView>[0]) => {
    const shown = inTeamView(viewType, tasks, every);
    expect(shown.tasks.map(({ statusId }) => statusId)).toEqual(
      shown.statuses.map(({ id }) => id),
    );
    return shown.statuses.map(({ name }) => name);
  };
  expect(namesIn("activeTasks")).toEqual(["In Review", "Todo", "In Progress"]);
  expect(namesIn("backlog")).toEqual(["Backlog", "Triage"]);
  expect(namesIn("allTasks")).toEqual(every.map(({ name }) => name));
});

test("dropping a card on a status column writes that status for the card's team, ignores its own column, and refuses another team's status", () => {
  const [row] = rowsOf([task(1, todo, mine)]);
  const otherTeamStatus = Status.parse({
    ...inProgress,
    id: "0190f6a0-0000-7000-8000-000000000598",
    projectId: "0190f6a0-0000-7000-8000-0000000000e2",
  });
  expect(row).toBeDefined();
  if (row === undefined) return;
  expect(cardDropWrite(row, { kind: "status", status: inProgress })).toEqual({
    statusId: inProgress.id,
  });
  expect(cardDropWrite(row, { kind: "status", status: todo })).toBe("same");
  expect(cardDropWrite(row, { kind: "status", status: otherTeamStatus })).toBe(
    "refused",
  );
});

test("dropping a card on a priority column writes that priority and ignores its own priority", () => {
  const [row] = rowsOf([task(1, todo, mine, { priority: 3 })]);
  expect(row).toBeDefined();
  if (row === undefined) return;
  expect(
    cardDropWrite(row, { kind: "priority", priority: 1, label: "Urgent" }),
  ).toEqual({ priority: 1 });
  expect(
    cardDropWrite(row, { kind: "priority", priority: 3, label: "Medium" }),
  ).toBe("same");
});

test("dropping a card on a status type column writes when the team has one status of that type, ignores its own, and refuses zero or multiple", () => {
  const [row] = rowsOf([task(1, todo, mine)]);
  const [startedRow] = rowsOf([task(2, inProgress, mine)]);
  expect(row).toBeDefined();
  expect(startedRow).toBeDefined();
  if (row === undefined || startedRow === undefined) return;
  expect(
    cardDropWrite(row, {
      kind: "statusType",
      type: "completed",
      label: "Done",
    }),
  ).toEqual({ statusId: done.id });
  expect(
    cardDropWrite(row, {
      kind: "statusType",
      type: "unstarted",
      label: "Todo",
    }),
  ).toBe("same");
  expect(
    cardDropWrite(row, {
      kind: "statusType",
      type: "started",
      label: "In Progress",
    }),
  ).toBe("refused");
  expect(
    cardDropWrite(row, { kind: "statusType", type: "triage", label: "Triage" }),
  ).toBe("refused");
  expect(
    cardDropWrite(startedRow, {
      kind: "statusType",
      type: "started",
      label: "In Progress",
    }),
  ).toBe("same");
});

test("dropping a card on a text or ungrouped column is refused", () => {
  const [row] = rowsOf([task(1, todo, mine)]);
  expect(row).toBeDefined();
  if (row === undefined) return;
  expect(cardDropWrite(row, { kind: "text", label: "Other" })).toBe("refused");
  expect(cardDropWrite(row, null)).toBe("refused");
});

function actor(
  id: ActorId,
  displayName: string,
  extra: Partial<ActorSummary> = {},
): ActorSummary {
  return ActorSummary.parse({
    id,
    kind: "human",
    handle: displayName.toLowerCase().replaceAll(/\s+/g, "_"),
    displayName,
    ownerId: null,
    deactivatedAt: null,
    ...extra,
  });
}

function member(a: ActorSummary): ProjectMember {
  return ProjectMember.parse({ actor: a, role: "member", joinedAt: at });
}

test("assignee groups put the viewer first, others by name, and Unassigned last, using assignee rather than delegate", () => {
  const zoe = ActorId.parse("0190f6a0-0000-7000-8000-00000000000c");
  const botId = ActorId.parse("0190f6a0-0000-7000-8000-00000000000d");
  const inactiveId = ActorId.parse("0190f6a0-0000-7000-8000-00000000000e");
  const visitorId = ActorId.parse("0190f6a0-0000-7000-8000-00000000000f");
  const meActor = actor(me, "Zara");
  const ada = actor(teammate, "Ada");
  const zoeActor = actor(zoe, "Zoe");
  const bot = actor(botId, "Coder", { kind: "agent", ownerId: teammate });
  const inactive = actor(inactiveId, "Deactivated", { deactivatedAt: at });
  const visitor = actor(visitorId, "Bruno");
  const actors = [meActor, ada, zoeActor, bot, inactive, visitor];
  const members = [meActor, ada, zoeActor, bot, inactive].map(member);
  const groups = groupRows(
    rowsOf([
      task(1, todo, { assigneeId: ada.id, delegateId: me }),
      task(2, todo, { assigneeId: bot.id, delegateId: null }),
      task(3, todo, { assigneeId: visitor.id, delegateId: null }),
      task(4, todo, { assigneeId: null, delegateId: null }),
    ]),
    "assignee",
    {
      ...context,
      assignee: { me, actors, members, visibility: "private" },
    },
  );
  expect(shown(groups)).toEqual([
    { heading: "Zara", rows: [] },
    { heading: "Ada", rows: ["ENG-1"] },
    { heading: "Bruno", rows: ["ENG-3"] },
    { heading: "Coder", rows: ["ENG-2"] },
    { heading: "Zoe", rows: [] },
    { heading: "Unassigned", rows: ["ENG-4"] },
  ]);
  expect(shown(withoutEmptyGroups(groups))).toEqual([
    { heading: "Ada", rows: ["ENG-1"] },
    { heading: "Bruno", rows: ["ENG-3"] },
    { heading: "Coder", rows: ["ENG-2"] },
    { heading: "Unassigned", rows: ["ENG-4"] },
  ]);
});

test("assignee groups carry the handle only for people who share a display name", () => {
  const twinId = ActorId.parse("0190f6a0-0000-7000-8000-00000000000c");
  const ada = actor(teammate, "Ada");
  const twin = actor(twinId, "Ada", { handle: Handle.parse("ada2") });
  const actors = [actor(me, "Zara"), ada, twin];
  const groups = groupRows(rowsOf([]), "assignee", {
    ...context,
    assignee: {
      me,
      actors,
      members: actors.map(member),
      visibility: "private",
    },
  });
  expect(
    groups.map(({ heading }) =>
      heading?.kind === "assignee" ? [heading.label, heading.handle] : null,
    ),
  ).toEqual([
    ["Zara", undefined],
    ["Ada", "ada"],
    ["Ada", "ada2"],
    ["Unassigned", undefined],
  ]);
});

test("dropping a card on an assignee column sets or clears the assignee, and refuses inactive actors or outsiders of a private team", () => {
  const visitorId = ActorId.parse("0190f6a0-0000-7000-8000-00000000000f");
  const inactiveId = ActorId.parse("0190f6a0-0000-7000-8000-00000000000e");
  const outsideAgentId = ActorId.parse("0190f6a0-0000-7000-8000-000000000010");
  const meActor = actor(me, "Zara");
  const ada = actor(teammate, "Ada");
  const visitor = actor(visitorId, "Bruno");
  const inactive = actor(inactiveId, "Deactivated", { deactivatedAt: at });
  const outsideAgent = actor(outsideAgentId, "Helper", {
    kind: "agent",
    ownerId: me,
  });
  const actors = [meActor, ada, visitor, inactive, outsideAgent];
  const members = [meActor, ada, inactive].map(member);
  const rows = rowsOf([
    task(1, todo, mine),
    task(2, todo, { assigneeId: visitor.id, delegateId: null }),
    task(3, todo, { assigneeId: inactive.id, delegateId: null }),
    task(4, todo, { assigneeId: outsideAgent.id, delegateId: null }),
  ]);
  const [mineRow] = rows;
  expect(mineRow).toBeDefined();
  if (mineRow === undefined) return;
  const headingFor = (visibility: "public" | "private", key: string) =>
    groupRows(rows, "assignee", {
      ...context,
      assignee: { me, actors, members, visibility },
    }).find((g) => g.key === key)?.heading ?? null;

  expect(cardDropWrite(mineRow, headingFor("private", me))).toBe("same");
  expect(cardDropWrite(mineRow, headingFor("private", ada.id))).toEqual({
    assigneeId: ada.id,
  });
  expect(cardDropWrite(mineRow, headingFor("private", "unassigned"))).toEqual({
    assigneeId: null,
  });
  expect(cardDropWrite(mineRow, headingFor("private", visitor.id))).toBe(
    "refused",
  );
  expect(cardDropWrite(mineRow, headingFor("private", inactive.id))).toBe(
    "refused",
  );
  expect(cardDropWrite(mineRow, headingFor("public", visitor.id))).toEqual({
    assigneeId: visitor.id,
  });
  expect(cardDropWrite(mineRow, headingFor("public", outsideAgent.id))).toBe(
    "refused",
  );
});

test("a new task can start with an assignee only for no one or an active member", () => {
  const visitorId = ActorId.parse("0190f6a0-0000-7000-8000-00000000000f");
  const ada = actor(teammate, "Ada");
  const visitor = actor(visitorId, "Bruno");
  const groups = groupRows(
    rowsOf([task(1, todo, { assigneeId: visitor.id, delegateId: null })]),
    "assignee",
    {
      ...context,
      assignee: {
        me,
        actors: [ada, visitor],
        members: [member(ada)],
        visibility: "public",
      },
    },
  );
  expect(
    groups.map(
      ({ heading }) => heading?.kind === "assignee" && heading.startable,
    ),
  ).toEqual([true, false, true]);
});
