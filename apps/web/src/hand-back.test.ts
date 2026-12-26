import {
  problemMediaType,
  problemType,
  TaskDetail,
  TimelineItem,
  UpdateTask,
} from "@resolay/schema";
import { afterEach, describe, expect, test, vi } from "vitest";
import { handedBack, handOffOnce, openQuestion } from "./hand-back.ts";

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

const said = (
  minute: number,
  authorId: string,
  body: string,
  parent: number | null = null,
) =>
  TimelineItem.parse({
    kind: "comment",
    comment: {
      id: id(200 + minute),
      taskId,
      authorId,
      type: "comment",
      changeId: null,
      parentId: parent === null ? null : id(200 + parent),
      body,
      createdAt: at(minute),
      editedAt: null,
      deletedAt: null,
    },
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
    const found = handedBack(timeline, task(), reader);
    expect(found).toBe(
      typeof expected === "number" ? timeline[expected] : expected,
    );
  });
});

describe("openQuestion", () => {
  const held = task({
    delegateId: drift,
    holderId: drift,
    holderSince: at(2),
  });
  const ask = (timeline: TimelineItem[]) =>
    openQuestion(timeline, held, reader, (body) => body.includes("@mira"))?.id;

  test.each([
    [
      "the oldest one is shown",
      [said(3, drift, "@mira Red?"), said(4, drift, "@mira Oak?")],
      3,
    ],
    [
      "a comment without the reader's name is not one",
      [said(3, drift, "Red.")],
      null,
    ],
    [
      "one by someone who does not have the task is not one",
      [said(3, cobalt, "@mira Red?")],
      null,
    ],
    [
      "a later comment by the reader answers it",
      [said(3, drift, "@mira Red?"), said(4, me, "Red.")],
      null,
    ],
    [
      "a comment by someone else does not",
      [said(3, drift, "@mira Red?"), said(4, ben, "Red.")],
      3,
    ],
    [
      "a reply in its thread answers it",
      [
        said(3, drift, "@mira Red?"),
        said(4, ben, "Hm.", 3),
        said(5, me, "Red.", 4),
      ],
      null,
    ],
    [
      "a reply in another thread does not",
      [
        said(1, ben, "Oak?"),
        said(3, drift, "@mira Red?"),
        said(4, me, "Oak.", 1),
      ],
      3,
    ],
    [
      "giving the task to the agent settles the earlier ones",
      [said(1, drift, "@mira Red?"), moved(2, me, { delegate: [null, drift] })],
      null,
    ],
    [
      "one from before someone else gave the agent the task stays",
      [
        said(1, drift, "@mira Red?"),
        moved(2, ben, { delegate: [null, drift] }),
      ],
      1,
    ],
  ])("%s", (_, timeline, minute) => {
    expect(ask(timeline)).toBe(minute === null ? undefined : id(200 + minute));
  });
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

  test("a task that left the reader and came back is not given back, whether the page has read it or not", async () => {
    const back = { holderSince: at(9) };
    const sent = answering(stale, latest(back));
    await expect(handOffOnce(opened)(opened, change)).rejects.toMatchObject({
      status: 412,
    });
    expect(sent).toHaveLength(1);
    await expect(handOffOnce(opened)(task(back), change)).rejects.toThrow(
      "Your note is kept.",
    );
    expect(sent).toHaveLength(1);
  });

  test("Delegate to… does not look at how long the reader has the task", async () => {
    const sent = answering(stale, latest({ holderSince: at(9) }), saved);
    await handOffOnce()(opened, change);
    expect(sent).toHaveLength(2);
  });
});
