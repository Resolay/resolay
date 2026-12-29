import {
  problemMediaType,
  problemType,
  TaskDetail,
  TimelineItem,
  UpdateTask,
} from "@resolay/schema";
import { afterEach, describe, expect, test, vi } from "vitest";
import { handedBack, handOffOnce } from "./hand-back.ts";

const id = (last: number) =>
  `01960000-0000-7000-8000-${String(last).padStart(12, "0")}`;
const [me, ben, cobalt, drift] = [id(1), id(2), id(3), id(4)] as const;
const at = (minute: number) =>
  `2026-12-26T10:${String(minute).padStart(2, "0")}:00.000Z`;
const taskId = id(10);

type Side = string | null;
const moved = (
  minute: number,
  actorId: string,
  who: { assignee?: [Side, Side]; delegate?: [Side, Side] },
) =>
  TimelineItem.parse({
    kind: "change",
    change: {
      id: id(100 + minute),
      taskId,
      actorId,
      createdAt: at(minute),
      relay: who.assignee !== undefined || who.delegate !== undefined,
      changes: {
        ...(who.assignee && {
          assigneeId: { from: who.assignee[0], to: who.assignee[1] },
        }),
        ...(who.delegate && {
          delegateId: { from: who.delegate[0], to: who.delegate[1] },
        }),
      },
    },
    handoff: null,
  });

const task = (fields: object = {}) =>
  TaskDetail.parse({
    id: taskId,
    identifier: "ENG-16",
    projectId: id(11),
    number: 16,
    title: "Mend the fence",
    description: "",
    statusId: id(12),
    priority: 0,
    assigneeId: me,
    delegateId: null,
    holderId: me,
    holderSince: at(3),
    parentId: null,
    labelIds: [],
    dueOn: null,
    outcomeId: null,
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
    version: 7,
    createdAt: at(1),
    updatedAt: at(3),
    completedAt: null,
    canceledAt: null,
    archivedAt: null,
    ...fields,
  });
const reader = task().creatorId;

describe("handedBack", () => {
  const made = moved(1, me, { assignee: [null, me] });
  const given = moved(2, me, { delegate: [null, cobalt] });
  const returned = moved(3, cobalt, { delegate: [cobalt, null] });

  test.each([
    [
      "the author assigned themselves and delegated to the reader",
      ben,
      ben,
      me,
      true,
    ],
    ["the author assigned and delegated to others", drift, ben, me, false],
    ["the author only assigned the reader", ben, me, null, false],
    ["the author delegated another assignee's task", drift, ben, me, false],
  ])("at creation when %s", (_, author, assignee, delegate, expected) => {
    const creation = moved(3, author, {
      assignee: [null, assignee],
      ...(delegate && { delegate: [null, delegate] as [Side, Side] }),
    });
    expect(
      handedBack(
        [creation],
        task({ assigneeId: assignee, delegateId: delegate }),
        reader,
      )?.canReturn ?? false,
    ).toBe(expected);
  });

  test.each([
    ["the agent gave it back", [made, given, returned], returned],
    [
      "the agent has the task as assignee and delegated it to the reader",
      [
        moved(1, ben, { assignee: [null, cobalt] }),
        moved(3, cobalt, { delegate: [null, me] }),
      ],
      1,
    ],
    [
      "someone else took it from the agent",
      [made, given, moved(3, ben, { delegate: [cobalt, null] })],
      null,
    ],
    [
      "an agent that did not have it gave it to the reader",
      [made, given, moved(3, drift, { delegate: [cobalt, null] })],
      null,
    ],
    [
      "the newest hand-off changed only the assignee",
      [
        moved(1, ben, { assignee: [null, ben] }),
        moved(2, ben, { delegate: [null, cobalt] }),
        moved(3, cobalt, { delegate: [cobalt, me] }),
        moved(4, drift, { assignee: [ben, drift] }),
      ],
      2,
    ],
    [
      "the task was reopened since",
      [
        made,
        given,
        moved(2, cobalt, { delegate: [cobalt, null] }),
        moved(3, me, {}),
      ],
      null,
    ],
  ])("when %s", (_, timeline, expected) => {
    const found = handedBack(timeline, task(), reader)?.item ?? null;
    expect(found).toBe(
      typeof expected === "number" ? timeline[expected] : expected,
    );
  });

  test.each(["completedAt", "canceledAt", "archivedAt"])(
    "not when the task has %s",
    (field) => {
      const timeline = [made, given, returned];
      expect(handedBack(timeline, task({ [field]: at(5) }), reader)).toBeNull();
    },
  );
});

describe("handOffOnce", () => {
  afterEach(() => void vi.unstubAllGlobals());
  const opened = task();
  const change = UpdateTask.parse({ delegateId: cobalt, handoffNote: "Red." });
  const statuses = {
    "precondition-failed": 412,
    "actor-not-member": 422,
    "database-unavailable": 503,
  };
  const refusal = (slug: keyof typeof statuses) => () =>
    Response.json(
      {
        type: problemType(slug),
        title: "No",
        status: statuses[slug],
        version: 9,
      },
      {
        status: statuses[slug],
        headers: { "content-type": problemMediaType },
      },
    );
  const unanswered = refusal("database-unavailable");
  const stale = refusal("precondition-failed");
  const saved = () => Response.json({ task: opened, change: null });
  const latest = (fields: object) => () =>
    Response.json(task({ version: 9, ...fields }));

  function answering(...answers: (() => Response)[]) {
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("location", { href: "https://resolay.example.test/" });
    const sent: { version: string | null; key: string | null; body: string }[] =
      [];
    vi.stubGlobal("fetch", async (request: Request) => {
      if (request.method === "PATCH")
        sent.push({
          version: request.headers.get("if-match"),
          key: request.headers.get("idempotency-key"),
          body: await request.text(),
        });
      const answer = answers.shift();
      if (!answer) throw new Error("No answer is left");
      return answer();
    });
    return sent;
  }

  test("after no answer the same request goes again, also when the page has a newer task, and other text is a new request", async () => {
    const sent = answering(unanswered, unanswered, saved);
    const save = handOffOnce(opened);
    const newer = task({
      version: 8,
      holderId: cobalt,
      delegateId: cobalt,
      holderSince: at(4),
    });
    await expect(save(opened, change)).rejects.toThrow();
    await expect(save(newer, change)).rejects.toThrow();
    expect(sent[1]).toEqual(sent[0]);
    await save(opened, UpdateTask.parse({ ...change, handoffNote: "Blue." }));
    expect(sent[2]?.key).not.toBe(sent[0]?.key);
    expect(sent[2]).toMatchObject({
      version: '"7"',
      body: JSON.stringify({ ...change, handoffNote: "Blue." }),
    });
  });

  test("a refused request is not repeated with its key", async () => {
    const sent = answering(refusal("actor-not-member"), saved);
    const save = handOffOnce(opened);
    await expect(save(opened, change)).rejects.toThrow();
    await save(opened, change);
    expect(sent[1]?.key).not.toBe(sent[0]?.key);
  });

  test("after another field changed it is sent once more with a new key, and that request is the one repeated after no answer", async () => {
    const sent = answering(
      stale,
      latest({ title: "Paint the fence" }),
      unanswered,
      saved,
    );
    const save = handOffOnce(opened);
    await expect(save(opened, change)).rejects.toThrow();
    await save(opened, change);
    expect(sent.map(({ version }) => version)).toEqual(['"7"', '"9"', '"9"']);
    expect(sent[1]?.key).not.toBe(sent[0]?.key);
    expect(sent[2]).toEqual(sent[1]);
  });

  test.each([
    ["left the reader and came back", { holderSince: at(9) }],
    ["has another assignee", { assigneeId: ben, delegateId: me }],
    ["was completed", { completedAt: at(9) }],
    ["was canceled", { canceledAt: at(9) }],
    ["was archived", { archivedAt: at(9) }],
  ])(
    "a task that %s is not handed off, whether the page has read it or not",
    async (_, fields) => {
      for (const seen of [opened, task({ version: 9, ...fields })]) {
        const sent = answering(stale, latest(fields));
        await expect(handOffOnce(opened)(seen, change)).rejects.toMatchObject({
          status: 412,
        });
        expect(sent.map(({ version }) => version)).toEqual(['"7"']);
      }
    },
  );
});
