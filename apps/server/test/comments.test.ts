import {
  ActorId,
  Comment,
  CommentId,
  ProjectId,
  type Task,
  TaskId,
} from "@resolay/schema";
import { beforeAll, describe, expect, test } from "vitest";
import { editComment, postComment } from "../src/domain/comments.ts";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  joinAsOwner,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  eventsAfter,
  eventsOfType,
  lastSeq,
  newTask,
  patchTask,
  person,
  projectWithStatuses,
  refused,
  type TestProject,
  written,
} from "./task-fixtures.ts";

let workspace: Workspace;
let alice: { credentials: Credentials; id: string };
let bob: { credentials: Credentials; id: string };
let projects = 0;

beforeAll(async () => {
  workspace = await setUpWorkspace();
  alice = await person(workspace, "alice");
  bob = await person(workspace, "bob");
});

async function taskWithTeam(): Promise<{ project: TestProject; task: Task }> {
  projects += 1;
  const project = await projectWithStatuses(
    workspace,
    alice.credentials,
    `K${projects}`,
  );
  await setMember(workspace, project.key, bob.id, "member", alice.credentials);
  const task = await newTask(workspace, alice.credentials, {
    projectId: project.id,
    title: "Ship CSV export",
  });
  return { project, task };
}

function post(
  ref: string,
  body: Record<string, unknown>,
  as: Credentials = alice.credentials,
  headers: Record<string, string> = {},
): Promise<Sent> {
  return send(workspace.app, "POST", `/api/v1/tasks/${ref}/comments`, {
    as,
    body,
    headers,
  });
}

async function posted(
  ref: string,
  body: Record<string, unknown>,
  as: Credentials = alice.credentials,
): Promise<Comment> {
  const sent = await post(ref, body, as);
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return Comment.parse(sent.body);
}

function edit(
  id: string,
  body: unknown,
  as: Credentials = alice.credentials,
  ifMatch?: string,
) {
  return send(workspace.app, "PATCH", `/api/v1/comments/${id}`, {
    as,
    body,
    headers: ifMatch === undefined ? {} : { "if-match": ifMatch },
  });
}

const tagOf = ({ createdAt, editedAt }: Comment) =>
  `"${editedAt ?? createdAt}"`;

function remove(id: string, as: Credentials = alice.credentials) {
  return send(workspace.app, "DELETE", `/api/v1/comments/${id}`, { as });
}

async function listed(ref: string, query = ""): Promise<Comment[]> {
  const comments: Comment[] = [];
  let cursor: string | null = null;
  do {
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${ref}/comments?${query}${cursor ? `&cursor=${cursor}` : ""}`,
      { as: alice.credentials },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const page = sent.body as { data: unknown[]; nextCursor: string | null };
    comments.push(...page.data.map((row) => Comment.parse(row)));
    cursor = page.nextCursor;
  } while (cursor);
  return comments;
}

describe("comments", () => {
  test("a comment lands on a task the caller reads, lists in order, and comment.created lists the actors it mentions", async () => {
    const { task } = await taskWithTeam();
    const from = await lastSeq(workspace);
    const first = await posted(task.identifier, {
      body: "@bob can you check the export format?",
    });
    expect(first).toMatchObject({
      taskId: task.id,
      authorId: alice.id,
      type: "comment",
      changeId: null,
      parentId: null,
      editedAt: null,
      deletedAt: null,
    });
    const second = await posted(
      task.id,
      { body: "Looks right to me." },
      bob.credentials,
    );
    expect((await listed(task.id)).map((c) => c.id)).toEqual([
      first.id,
      second.id,
    ]);

    const created = eventsOfType(
      await eventsAfter(workspace, from, "comment.*", alice.credentials),
      "comment.created",
    );
    expect(created.map((event) => event.data.mentions)).toEqual([[bob.id], []]);
    const { reactions: _, ...eventFirst } = first;
    expect(created[0]).toMatchObject({
      subject: { type: "comment", id: first.id },
      taskId: task.id,
      data: { object: eventFirst },
    });
  });

  test("a reply answers a comment of the same task, and any other parent is refused with comment-parent-not-on-task", async () => {
    const { task } = await taskWithTeam();
    const { task: other } = await taskWithTeam();
    const question = await posted(task.id, { body: "Postgres or SQLite?" });
    const reply = await posted(
      task.id,
      { body: "Postgres.", parentId: question.id },
      bob.credentials,
    );
    expect(reply.parentId).toBe(question.id);
    const elsewhere = await posted(other.id, { body: "Unrelated." });
    refused(
      await post(task.id, { body: "Lost reply.", parentId: elsewhere.id }),
      "comment-parent-not-on-task",
    );
    refused(
      await post(task.id, {
        body: "Lost reply.",
        parentId: "00000000-0000-7000-8000-000000000000",
      }),
      "comment-parent-not-on-task",
    );
  });

  test("posting a handoff comment directly is refused with handoff-needs-change", async () => {
    const { task } = await taskWithTeam();
    refused(
      await post(task.id, { body: "Over to you.", type: "handoff" }),
      "handoff-needs-change",
    );
    expect(await listed(task.id)).toEqual([]);
  });

  test("a human posting agent_progress is refused with agent-progress-agents-only", async () => {
    const { task } = await taskWithTeam();
    refused(
      await post(task.id, {
        body: "Reading the spec.",
        type: "agent_progress",
      }),
      "agent-progress-agents-only",
    );
  });

  test("the comment rule lets an agent post agent_progress and refuses the same post from a human", () => {
    const on = {
      id: TaskId.parse("01930000-0000-7000-8000-000000000001"),
      projectId: ProjectId.parse("01930000-0000-7000-8000-000000000002"),
    };
    const draft = {
      id: CommentId.parse("01930000-0000-7000-8000-000000000003"),
      at: "2026-12-05T09:00:00.000Z",
      mentions: [],
    };
    const author = ActorId.parse("01930000-0000-7000-8000-000000000004");
    const request = {
      body: "Reading the spec.",
      type: "agent_progress" as const,
      parentId: null,
    };
    const byAgent = postComment(
      request,
      on,
      null,
      { id: author, kind: "agent" },
      draft,
    );
    expect("problem" in byAgent ? byAgent : byAgent.comment.type).toBe(
      "agent_progress",
    );
    for (const kind of ["human", "system"] as const) {
      expect(
        postComment(request, on, null, { id: author, kind }, draft),
      ).toEqual({ problem: "agent-progress-agents-only" });
    }
  });

  test("a handle in code is no mention until an edit moves it out of the code", async () => {
    const { task } = await taskWithTeam();
    const from = await lastSeq(workspace);
    const original = await posted(task.id, { body: "Run `@bob`." });
    expect((await edit(original.id, { body: "Run @bob." })).status).toBe(200);
    expect(
      (await eventsAfter(workspace, from, "comment.*", alice.credentials)).map(
        (event) => [
          event.type,
          "mentions" in event.data ? event.data.mentions : "absent",
        ],
      ),
    ).toEqual([
      ["comment.created", []],
      ["comment.updated", [bob.id]],
    ]);
  });

  test("an edit changes the body only, sets editedAt, and emits comment.updated with the previous body and the new mentions", async () => {
    const { task } = await taskWithTeam();
    const original = await posted(task.id, { body: "First draft." });
    const from = await lastSeq(workspace);
    const sent = await edit(original.id, { body: "Second draft, @bob." });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const edited = Comment.parse(sent.body);
    expect(edited).toMatchObject({
      id: original.id,
      type: "comment",
      changeId: null,
      body: "Second draft, @bob.",
      createdAt: original.createdAt,
    });
    expect(edited.editedAt).not.toBeNull();

    const repeat = await edit(original.id, { body: "Second draft, @bob." });
    expect(Comment.parse(repeat.body)).toEqual(edited);
    const [updated, ...more] = await eventsAfter(
      workspace,
      from,
      "comment.*",
      alice.credentials,
    );
    expect(more).toEqual([]);
    const { reactions: _, ...eventComment } = edited;
    expect(updated).toMatchObject({
      type: "comment.updated",
      data: {
        object: eventComment,
        previous: { body: "First draft.", editedAt: null },
        mentions: [bob.id],
      },
    });
    for (const body of [
      { body: "x", type: "agent_progress" },
      { body: "x", changeId: null },
      { body: "" },
    ]) {
      refused(await edit(original.id, body), "validation");
    }
  });

  test("an edit with If-Match is saved only over the text it names, and a refusal carries the current comment and changes nothing", async () => {
    const { task } = await taskWithTeam();
    const original = await posted(task.id, { body: "One box on Monday." });
    const save = (body: string, ifMatch?: string) =>
      edit(original.id, { body }, alice.credentials, ifMatch);
    const saved = await save("One box on Friday.", tagOf(original));
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const friday = Comment.parse(saved.body);

    const from = await lastSeq(workspace);
    const stale = await save("Two boxes on Monday.", tagOf(original));
    expect(refused(stale, "precondition-failed")).toMatchObject({
      status: 412,
      title: "The comment changed since the edit in If-Match",
      comment: friday,
    });
    for (const malformed of [
      '"1"',
      tagOf(friday).slice(1, -1),
      `W/${tagOf(friday)}`,
      '"2026-01-01"',
    ])
      expect(
        refused(await save("Malformed.", malformed), "validation"),
      ).toMatchObject({ errors: [{ in: "header", pointer: "/if-match" }] });
    expect(await listed(task.id)).toEqual([friday]);

    const repeated = await save("One box on Friday.", tagOf(original));
    expect(repeated.status).toBe(200);
    expect(repeated.body).toEqual(friday);
    expect(
      await eventsAfter(workspace, from, "comment.*", alice.credentials),
    ).toEqual([]);

    const again = await save("Two boxes on Friday.", tagOf(friday));
    expect(again.status).toBe(200);
    for (const ifMatch of [undefined, "*"])
      expect((await save(`Over ${ifMatch}.`, ifMatch)).status).toBe(200);
  });

  test("two edits at the same moment have different editedAt, also after a clock that ran ahead", async () => {
    const { project, task } = await taskWithTeam();
    const original = await posted(task.id, { body: "First." });
    const at = original.createdAt;
    const actor = { id: original.authorId, kind: "human" as const };
    const next = (stored: Comment, body: string) => {
      const written = editComment(
        stored,
        ProjectId.parse(project.id),
        actor,
        body,
        null,
        {
          at,
          mentions: [],
        },
      );
      if ("problem" in written) throw new Error(written.problem);
      return written.comment;
    };
    const second = next(original, "Second.");
    const third = next(second, "Third.");
    expect(new Set([original, second, third].map(tagOf)).size).toBe(3);

    await workspace.pool.query(
      "UPDATE comment SET edited_at = now() + interval '1 hour' WHERE id = $1",
      [original.id],
    );
    const [ahead] = await listed(task.id);
    if (!ahead) throw new Error("The comment is listed");
    const sent = await Promise.all(
      ["Mine.", "Also mine."].map((body) =>
        edit(original.id, { body }, alice.credentials, tagOf(ahead)),
      ),
    );
    expect(sent.map(({ status }) => status).sort()).toEqual([200, 412]);
    const [stored] = await listed(task.id);
    expect(Date.parse(stored?.editedAt ?? "")).toBeGreaterThan(
      Date.parse(ahead.editedAt ?? ""),
    );
  });

  test("If-Match changes no answer about a comment that is deleted, unreadable or someone else's", async () => {
    const { task } = await taskWithTeam();
    const mine = await posted(task.id, { body: "Mine." });
    const current = Comment.parse((await edit(mine.id, { body: "New." })).body);
    const outsider = (await person(workspace, `match${projects}`)).credentials;
    for (const ifMatch of [undefined, "*", tagOf(mine), tagOf(current)]) {
      const save = (as: Credentials) =>
        edit(mine.id, { body: "Yours." }, as, ifMatch);
      refused(await save(bob.credentials), "forbidden");
      refused(await save(outsider), "not-found");
    }
    expect((await remove(mine.id)).status).toBe(204);
    for (const ifMatch of [undefined, "*", tagOf(mine), tagOf(current)])
      refused(
        await edit(mine.id, { body: "Back." }, alice.credentials, ifMatch),
        "comment-deleted",
      );
  });

  test("a hand-off note's author edits its body, and the note keeps its type and its change", async () => {
    const { task } = await taskWithTeam();
    const handoff = written(
      await patchTask(workspace, alice.credentials, task.id, {
        delegateId: bob.id,
        handoffNote: "Add CSV export.",
      }),
    ).change?.handoff;
    if (!handoff) throw new Error("The hand-off wrote no note");
    const sent = await edit(handoff.id, { body: "Add CSV and TSV export." });
    expect(sent.status).toBe(200);
    expect(Comment.parse(sent.body)).toMatchObject({
      type: "handoff",
      changeId: handoff.changeId,
      body: "Add CSV and TSV export.",
    });
    refused(
      await edit(handoff.id, { body: "Mine now." }, bob.credentials),
      "forbidden",
    );
  });

  test("only the author edits or deletes a comment, and a comment on an unreadable task is a 404", async () => {
    const { project, task } = await taskWithTeam();
    await joinAsOwner(workspace, project.key);
    const mine = await posted(task.id, { body: "Mine." });
    refused(
      await edit(mine.id, { body: "Yours." }, bob.credentials),
      "forbidden",
    );
    refused(await remove(mine.id, bob.credentials), "forbidden");
    refused(
      await edit(mine.id, { body: "Admin edit." }, workspace.admin),
      "forbidden",
    );
    const outsider = (await person(workspace, `out${projects}`)).credentials;
    refused(await edit(mine.id, { body: "Hi." }, outsider), "not-found");
    refused(await remove(mine.id, outsider), "not-found");
    refused(await post(task.id, { body: "Hi." }, outsider), "not-found");
    expect((await listed(task.id)).map((c) => c.body)).toEqual(["Mine."]);
  });

  test("a deleted comment stays listed with an empty body and deletedAt, deleting again changes nothing, and editing it is refused with comment-deleted", async () => {
    const { task } = await taskWithTeam();
    const doomed = await posted(task.id, { body: "Ping @bob about it." });
    const from = await lastSeq(workspace);
    expect((await remove(doomed.id)).status).toBe(204);
    expect((await remove(doomed.id)).status).toBe(204);
    const [shown] = await listed(task.id);
    expect(shown).toMatchObject({ id: doomed.id, body: "" });
    expect(shown?.deletedAt).not.toBeNull();
    refused(await edit(doomed.id, { body: "Back." }), "comment-deleted");

    const events = await eventsAfter(
      workspace,
      from,
      "comment.*",
      alice.credentials,
    );
    expect(events.map((event) => event.type)).toEqual(["comment.deleted"]);
    expect(events[0]).toMatchObject({
      data: { object: { id: doomed.id, body: "" }, mentions: [bob.id] },
    });
    const { rows } = await workspace.pool.query<{ body: string }>(
      "SELECT body FROM comment WHERE id = $1",
      [doomed.id],
    );
    expect(rows[0]?.body).toBe("Ping @bob about it.");
  });

  test("the type filter keeps one type, and cursor pages list every comment once in order", async () => {
    const { task } = await taskWithTeam();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push((await posted(task.id, { body: `Comment ${i}` })).id);
    }
    const handoff = written(
      await patchTask(workspace, alice.credentials, task.id, {
        delegateId: bob.id,
        handoffNote: "Yours.",
      }),
    ).change?.handoff;
    expect((await listed(task.id, "limit=2")).map((c) => c.id)).toEqual([
      ...ids,
      handoff?.id,
    ]);
    expect((await listed(task.id, "type=handoff")).map((c) => c.id)).toEqual([
      handoff?.id,
    ]);
    expect(await listed(task.id, "type=agent_progress")).toEqual([]);
  });

  test("writing comments needs the comments:write scope", async () => {
    const { task } = await taskWithTeam();
    const readOnly = await personalToken(workspace, alice.credentials, [
      "read",
      "tasks:write",
    ]);
    refused(await post(task.id, { body: "Hi." }, readOnly), "forbidden");
    const commenter = await personalToken(workspace, alice.credentials, [
      "read",
      "comments:write",
    ]);
    expect((await post(task.id, { body: "Hi." }, commenter)).status).toBe(201);
  });

  test("a retried post with the same Idempotency-Key writes one comment and replays the first answer", async () => {
    const { task } = await taskWithTeam();
    const headers = { "idempotency-key": "comment-once" };
    const first = await post(
      task.id,
      { body: "Once." },
      alice.credentials,
      headers,
    );
    const again = await post(
      task.id,
      { body: "Once." },
      alice.credentials,
      headers,
    );
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(again.body).toEqual(first.body);
    expect(await listed(task.id)).toHaveLength(1);
  });
});
