import {
  type ContextBundle,
  contextCapBytes,
  DiscussionComment,
  type Event,
  Timeline,
} from "@resolay/schema";
import { beforeAll, describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  joinAsOwner,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  eventsAfter,
  inEvents,
  lastSeq,
  link,
  newTask,
  patchTask,
  person,
  postTask,
  written,
} from "./task-fixtures.ts";

let workspace: Workspace;
let alice: { credentials: Credentials; id: string };
let coder: { credentials: Credentials; id: string };
let projectId: string;

beforeAll(async () => {
  workspace = await setUpWorkspace();
  alice = await person(workspace, "alice");
  const agent = await addAgent(workspace, "coder");
  coder = { id: agent.id, credentials: await agentToken(workspace, agent) };
  projectId = (await createProject(workspace, alice.credentials, "ENG")).id;
  await joinAsOwner(workspace, "ENG");
  await setMember(workspace, "ENG", coder.id);
});

function comment(
  as: Credentials,
  ref: string,
  body: string,
  type: "comment" | "agent_progress" = "comment",
) {
  return send(workspace.app, "POST", `/api/v1/tasks/${ref}/comments`, {
    as,
    body: { body, type },
  });
}

function contextOf(event: Event | undefined): ContextBundle {
  if (
    !event ||
    !(
      event.type === "task.assigned" ||
      event.type === "task.delegated" ||
      event.type === "comment.created"
    ) ||
    !event.data.context
  ) {
    throw new Error(`No context on ${event?.type}`);
  }
  return event.data.context;
}

async function lastOfType(from: number, type: Event["type"]) {
  return (await eventsAfter(workspace, from, "task.*,comment.*"))
    .filter((event) => event.type === type)
    .at(-1);
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

describe("the context of a hand-off", () => {
  test("task.delegated carries the task, the relay trail with its notes in order, the direct graph neighbors, the latest 20 comments oldest first, and the workspace and project guidance", async () => {
    await send(workspace.app, "PATCH", "/api/v1/workspace", {
      as: workspace.admin,
      body: { agentGuidance: "Small pull requests." },
    });
    await send(workspace.app, "PATCH", "/api/v1/projects/ENG", {
      as: alice.credentials,
      body: { agentGuidance: "Run pnpm test." },
    });
    const as = alice.credentials;
    const parent = await newTask(workspace, as, { projectId, title: "Parent" });
    const created = written(
      await postTask(workspace, as, {
        projectId,
        title: "Export",
        parentId: parent.id,
        assigneeId: alice.id,
      }),
      201,
    );
    const ref = created.task.id;
    const child = await newTask(workspace, as, {
      projectId,
      title: "Child",
      parentId: ref,
    });
    const blocker = await newTask(workspace, as, { projectId, title: "B" });
    const waiting = await newTask(workspace, as, { projectId, title: "W" });
    await link(workspace, as, ref, blocker.id);
    await link(workspace, as, waiting.id, ref);
    const bodies = Array.from({ length: 22 }, (_, i) => `Note ${i}`);
    for (const [i, body] of bodies.entries()) {
      const sent =
        i % 2 === 0
          ? await comment(as, ref, body)
          : await comment(coder.credentials, ref, body, "agent_progress");
      expect(sent.status).toBe(201);
    }
    const handOffs = [
      [as, coder.id, "Over to you."],
      [coder.credentials, null, "Postgres or SQLite?"],
      [as, coder.id, "Postgres."],
    ] as const;
    const results = [];
    let from = 0;
    for (const [by, delegateId, handoffNote] of handOffs) {
      from = await lastSeq(workspace);
      results.push(
        written(
          await patchTask(workspace, by, ref, { delegateId, handoffNote }),
        ),
      );
    }

    const context = contextOf(await lastOfType(from, "task.delegated"));
    expect(context.task).toEqual(inEvents(results.at(-1)?.task));
    const trail = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${ref}/timeline?relay=true`,
      { as },
    );
    expect(context.relayTrail).toEqual(Timeline.parse(trail.body).data);
    expect(
      context.relayTrail.map((item) =>
        item.kind === "change" ? (item.handoff?.body ?? null) : "comment",
      ),
    ).toEqual([null, "Over to you.", "Postgres or SQLite?", "Postgres."]);
    expect(context.graph.parent).toEqual({
      id: parent.id,
      identifier: parent.identifier,
      projectId,
      outcomeId: null,
      title: "Parent",
      statusType: "backlog",
      assigneeId: null,
      delegateId: null,
      holderId: null,
      isBlocked: false,
      parentId: null,
    });
    const identifiers = (nodes: readonly object[]) =>
      nodes.map((node) => ("identifier" in node ? node.identifier : null));
    expect(identifiers(context.graph.children)).toEqual([child.identifier]);
    expect(identifiers(context.graph.blockers)).toEqual([blocker.identifier]);
    expect(identifiers(context.graph.blocking)).toEqual([waiting.identifier]);
    expect(context.comments.map((each) => each.body)).toEqual(bodies.slice(2));
    expect(context.hasOlderComments).toBe(true);
    expect(context.comments.map((each) => each.type)).toEqual(
      bodies
        .slice(2)
        .map((_, i) => (i % 2 === 0 ? "comment" : "agent_progress")),
    );
    expect(context.guidance).toEqual({
      workspace: "Small pull requests.",
      project: "Run pnpm test.",
    });
    expect(context.truncated).toBe(false);
  });

  test("task.created with an assignee and a delegate emits task.assigned and task.delegated with previous null, each with the context", async () => {
    const from = await lastSeq(workspace);
    const { task } = written(
      await postTask(workspace, alice.credentials, {
        projectId,
        title: "Created for an agent",
        assigneeId: alice.id,
        delegateId: coder.id,
        handoffNote: "Start here.",
      }),
      201,
    );
    const events = await eventsAfter(workspace, from, "task.*,comment.*");
    expect(events.map((event) => event.type)).toEqual([
      "task.created",
      "task.assigned",
      "task.delegated",
      "comment.created",
    ]);
    const [, assigned, delegated] = events;
    expect(
      assigned?.type === "task.assigned" && assigned.data.assignee,
    ).toEqual({
      previous: null,
      current: expect.objectContaining({ id: alice.id }),
    });
    expect(
      delegated?.type === "task.delegated" && delegated.data.delegate,
    ).toEqual({
      previous: null,
      current: expect.objectContaining({ id: coder.id }),
    });
    for (const event of [assigned, delegated]) {
      const context = contextOf(event);
      expect(context.task).toEqual(inEvents(task));
      expect(context.hasOlderComments).toBe(false);
      expect(context.relayTrail).toHaveLength(1);
      expect(context.relayTrail[0]?.handoff?.body).toBe("Start here.");
    }
  });

  test("setting the delegate to the assignee emits task.delegated with current null and the context", async () => {
    const { task } = written(
      await postTask(workspace, alice.credentials, {
        projectId,
        title: "Back to the assignee",
        assigneeId: alice.id,
        delegateId: coder.id,
      }),
      201,
    );
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, alice.credentials, task.id, {
        delegateId: alice.id,
      }),
    );
    const events = await eventsAfter(workspace, from, "task.*");
    expect(events.map((event) => event.type)).toEqual([
      "task.updated",
      "task.delegated",
    ]);
    const [, delegated] = events;
    expect(
      delegated?.type === "task.delegated" && delegated.data.delegate,
    ).toEqual({
      previous: expect.objectContaining({ id: coder.id }),
      current: null,
    });
    expect(contextOf(delegated).task.holderId).toBe(alice.id);
  });

  test("making the delegate the assignee clears the delegate: task.assigned, and task.delegated with current null, both with the context", async () => {
    const { task } = written(
      await postTask(workspace, alice.credentials, {
        projectId,
        title: "Delegate becomes assignee",
        assigneeId: alice.id,
        delegateId: coder.id,
      }),
      201,
    );
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, alice.credentials, task.id, {
        assigneeId: coder.id,
      }),
    );
    const events = await eventsAfter(workspace, from, "task.*");
    expect(events.map((event) => event.type)).toEqual([
      "task.updated",
      "task.assigned",
      "task.delegated",
    ]);
    const [, assigned, delegated] = events;
    expect(
      assigned?.type === "task.assigned" && assigned.data.assignee,
    ).toEqual({
      previous: expect.objectContaining({ id: alice.id }),
      current: expect.objectContaining({ id: coder.id }),
    });
    expect(
      delegated?.type === "task.delegated" && delegated.data.delegate,
    ).toEqual({
      previous: expect.objectContaining({ id: coder.id }),
      current: null,
    });
    for (const event of [assigned, delegated]) {
      expect(contextOf(event).task).toMatchObject({
        assigneeId: coder.id,
        delegateId: null,
        holderId: coder.id,
      });
    }
  });

  test("a delegate leaving the project returns its tasks with task.delegated that carries the context", async () => {
    const leaver = await addAgent(workspace, "leaver");
    await setMember(workspace, "ENG", leaver.id);
    const { task } = written(
      await postTask(workspace, alice.credentials, {
        projectId,
        title: "Left behind",
        assigneeId: alice.id,
        delegateId: leaver.id,
      }),
      201,
    );
    const from = await lastSeq(workspace);
    await send(
      workspace.app,
      "DELETE",
      `/api/v1/projects/ENG/members/${leaver.id}`,
      { as: workspace.admin },
    );
    const context = contextOf(await lastOfType(from, "task.delegated"));
    expect(context.task).toMatchObject({ id: task.id, delegateId: null });
    expect(context.relayTrail.at(-1)?.handoff?.body).toBe(
      "@leaver left the team, so the task returns to its assignee.",
    );
  });
});

describe("the context of a mention", () => {
  test("a comment that mentions someone carries the context, and one that mentions nobody does not", async () => {
    const task = await newTask(workspace, alice.credentials, {
      projectId,
      title: "Mentions",
    });
    const from = await lastSeq(workspace);
    expect((await comment(alice.credentials, task.id, "Plain.")).status).toBe(
      201,
    );
    expect(
      (await comment(alice.credentials, task.id, "@coder why did it fail?"))
        .status,
    ).toBe(201);
    const [plain, mention] = (
      await eventsAfter(workspace, from, "comment.created")
    ).map((event) => (event.type === "comment.created" ? event.data : null));
    expect(plain?.context).toBeUndefined();
    expect(mention?.mentions).toEqual([coder.id]);
    expect(mention?.context?.comments.map((each) => each.body)).toEqual([
      "Plain.",
      "@coder why did it fail?",
    ]);
  });

  test("a hand-off note that mentions someone carries the context on its comment.created", async () => {
    const task = await newTask(workspace, alice.credentials, {
      projectId,
      title: "Mentioned in a note",
      assigneeId: alice.id,
    });
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, alice.credentials, task.id, {
        delegateId: coder.id,
        handoffNote: "@coder over to you.",
      }),
    );
    const context = contextOf(await lastOfType(from, "comment.created"));
    expect(context.relayTrail.at(-1)?.handoff?.body).toBe(
      "@coder over to you.",
    );
  });
});

describe("the context cap", () => {
  test("a context over 256 KiB drops agent_progress comments oldest first, then other comments oldest first, keeps the description and the notes, and says truncated", async () => {
    const description = "d".repeat(100_000);
    const task = await newTask(workspace, alice.credentials, {
      projectId,
      title: "Big",
      description,
      assigneeId: alice.id,
    });
    for (let i = 0; i < 10; i += 1) {
      const body = `${i} ${"é".repeat(9_990)}`;
      expect((await comment(alice.credentials, task.id, body)).status).toBe(
        201,
      );
      expect(
        (await comment(coder.credentials, task.id, body, "agent_progress"))
          .status,
      ).toBe(201);
    }
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, alice.credentials, task.id, {
        delegateId: coder.id,
        handoffNote: "Over to you.",
      }),
    );
    const context = contextOf(await lastOfType(from, "task.delegated"));
    const listed = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${task.id}/comments?type=comment&limit=100`,
      { as: alice.credentials },
    );
    const plain = (listed.body as { data: unknown[] }).data.map((row) =>
      DiscussionComment.parse(row),
    );
    const kept = context.comments.length;
    expect(context.truncated).toBe(true);
    expect(context.hasOlderComments).toBe(true);
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(plain.length);
    expect(context.comments).toEqual(plain.slice(-kept));
    expect(bytes(context)).toBeLessThanOrEqual(contextCapBytes);
    const nextOlder = plain.at(-kept - 1);
    expect(bytes(context) + bytes(nextOlder) + 1).toBeGreaterThan(
      contextCapBytes,
    );
    expect(context.task.description).toBe(description);
    expect(context.relayTrail.at(-1)?.handoff?.body).toBe("Over to you.");
  });

  test("once no comment is left, the context shortens the task's description to fit, and only then drops hand-off notes, oldest first", async () => {
    const description = "あ".repeat(100_000);
    const task = await newTask(workspace, alice.credentials, {
      projectId,
      title: "Long description",
      description,
      assigneeId: alice.id,
    });
    expect((await comment(alice.credentials, task.id, "Hi.")).status).toBe(201);
    let from = await lastSeq(workspace);
    written(
      await patchTask(workspace, alice.credentials, task.id, {
        delegateId: coder.id,
        handoffNote: "Read the spec.",
      }),
    );
    const shortened = contextOf(await lastOfType(from, "task.delegated"));
    expect(shortened.truncated).toBe(true);
    expect(shortened.comments).toEqual([]);
    const kept = [...shortened.task.description].length;
    expect(kept).toBeGreaterThan(0);
    expect(description.startsWith(shortened.task.description)).toBe(true);
    expect(bytes(shortened)).toBeLessThanOrEqual(contextCapBytes);
    const copies =
      JSON.stringify(shortened).split(shortened.task.description).length - 1;
    expect(copies).toBeGreaterThan(0);
    expect(bytes(shortened) + copies * (bytes("あ") - 2)).toBeGreaterThan(
      contextCapBytes,
    );
    expect(shortened.relayTrail.at(-1)?.handoff?.body).toBe("Read the spec.");

    const note = (i: number) => `${i}${"あ".repeat(19_990)}`;
    const notes = [0, 1, 2, 3, 4].map(note);
    for (const [i, handoffNote] of notes.entries()) {
      from = await lastSeq(workspace);
      written(
        await patchTask(workspace, alice.credentials, task.id, {
          delegateId: i % 2 === 0 ? null : coder.id,
          handoffNote,
        }),
      );
    }
    const dropped = contextOf(await lastOfType(from, "task.delegated"));
    expect(dropped.task.description).toBe("");
    expect(bytes(dropped)).toBeLessThanOrEqual(contextCapBytes);
    const kept_notes = dropped.relayTrail.map((item) =>
      item.kind === "change" ? (item.handoff?.body ?? null) : "comment",
    );
    const firstKept = kept_notes.findIndex((body) => body !== null);
    expect(kept_notes.slice(firstKept)).toEqual(
      notes.slice(-kept_notes.slice(firstKept).length),
    );
    expect(kept_notes.slice(0, firstKept).every((body) => body === null)).toBe(
      true,
    );
    expect(kept_notes.slice(firstKept).length).toBeLessThan(notes.length);
  });
});
