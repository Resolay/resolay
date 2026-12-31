import {
  Comment,
  CommentResolution,
  Event,
  openApiDocument,
  WebhookPingEvent,
} from "@resolay/schema";
import { readWebhook } from "@resolay/sdk";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { z } from "zod";
import { database } from "../src/db/client.ts";
import { dispatchOnce, fanOut } from "../src/events/dispatcher.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { type Credentials, dispatcherFor, type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  agentToken,
  changeVisibility,
  joinAsOwner,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import { startReceiver } from "./receiver.ts";
import {
  eventsAfter,
  inboxOf,
  lastSeq,
  newTask,
  patchTask,
  person,
  projectWithStatuses,
  refused,
  written,
} from "./task-fixtures.ts";

let workspace: Workspace;
let alice: { credentials: Credentials; id: string };
let bob: { credentials: Credentials; id: string };
let teams = 0;

beforeAll(async () => {
  workspace = await setUpWorkspace();
  alice = await person(workspace, "alice");
  bob = await person(workspace, "bob");
});

async function setupTeam(visibility: "private" | "public" = "private") {
  teams += 1;
  const project = await projectWithStatuses(
    workspace,
    alice.credentials,
    `RT${teams}`,
  );
  if (visibility === "public") {
    const opened = await changeVisibility(
      workspace,
      alice.credentials,
      project.key,
      "public",
    );
    expect(opened.status, opened.text).toBe(200);
  }
  await setMember(workspace, project.key, bob.id, "member", alice.credentials);
  const task = await newTask(workspace, alice.credentials, {
    projectId: project.id,
    title: `Thread ${teams}`,
  });
  return { project, task };
}

function postComment(
  ref: string,
  body: Record<string, unknown>,
  as: Credentials = alice.credentials,
): Promise<Sent> {
  return send(workspace.app, "POST", `/api/v1/tasks/${ref}/comments`, {
    as,
    body,
  });
}

async function comment(
  ref: string,
  body: Record<string, unknown>,
  as: Credentials = alice.credentials,
): Promise<Comment> {
  const sent = await postComment(ref, body, as);
  expect(sent.status, sent.text).toBe(201);
  return Comment.parse(sent.body);
}

function resolveCall(
  id: string,
  action: "resolve" | "reopen",
  as: Credentials = bob.credentials,
): Promise<Sent> {
  return send(workspace.app, "POST", `/api/v1/comments/${id}/${action}`, {
    as,
  });
}

async function timelineComments(
  ref: string,
  as: Credentials = alice.credentials,
): Promise<Comment[]> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${ref}/timeline`,
    { as },
  );
  expect(sent.status, sent.text).toBe(200);
  const items = (sent.body as { data: { kind: string; comment?: unknown }[] })
    .data;
  return items.flatMap((item) =>
    item.kind === "comment" ? [Comment.parse(item.comment)] : [],
  );
}

describe("resolving comment threads", () => {
  test("people and agents who can comment resolve and reopen a root comment idempotently, and a new reply leaves it resolved", async () => {
    const { project, task } = await setupTeam("public");
    const visitor = await addUser(workspace, `vis${teams}`);
    const coder = await addAgent(workspace, `coder${teams}`);
    await setMember(
      workspace,
      project.key,
      coder.id,
      "member",
      alice.credentials,
    );
    const coderToken = await agentToken(workspace, coder);

    const root = await comment(task.identifier, {
      body: `Ask @coder${teams} and @bob about the schema.`,
    });
    expect(root).toMatchObject({ resolvedById: null, resolvedAt: null });

    await fanOut(database(workspace.pool));
    const notificationsBefore = (await inboxOf(workspace, bob.credentials))
      .length;
    const from = await lastSeq(workspace);

    const byVisitor = await resolveCall(
      root.id,
      "resolve",
      visitor.credentials,
    );
    expect(byVisitor.status, byVisitor.text).toBe(200);
    expect(Object.keys(byVisitor.body as object).sort()).toEqual([
      "id",
      "resolvedAt",
      "resolvedById",
    ]);
    const resolved = CommentResolution.parse(byVisitor.body);
    expect(resolved.id).toBe(root.id);
    expect(resolved.resolvedById).toBe(visitor.id);
    expect(resolved.resolvedAt).not.toBeNull();

    const repeated = await resolveCall(root.id, "resolve", bob.credentials);
    expect(repeated.status, repeated.text).toBe(200);
    expect(repeated.body).toEqual(resolved);

    const reply = await comment(
      task.id,
      { body: "Confirmed.", parentId: root.id },
      bob.credentials,
    );
    expect(reply).toMatchObject({
      parentId: root.id,
      resolvedById: null,
      resolvedAt: null,
    });
    const [afterReply] = await timelineComments(task.id);
    expect(afterReply).toMatchObject({
      id: root.id,
      resolvedById: visitor.id,
      resolvedAt: resolved.resolvedAt,
    });

    const reopened = await resolveCall(root.id, "reopen", coderToken);
    expect(reopened.status, reopened.text).toBe(200);
    expect(reopened.body).toEqual({
      id: root.id,
      resolvedById: null,
      resolvedAt: null,
    });

    const reopenedAgain = await resolveCall(root.id, "reopen", coderToken);
    expect(reopenedAgain.status).toBe(200);
    expect(reopenedAgain.body).toEqual({
      id: root.id,
      resolvedById: null,
      resolvedAt: null,
    });

    const schemas = openApiDocument().components?.schemas as Record<
      string,
      { properties?: Record<string, unknown> }
    >;
    expect(schemas.CommentResolution?.properties).toMatchObject({
      resolvedById: {
        anyOf: [{ $ref: "#/components/schemas/ActorId" }, { type: "null" }],
      },
      resolvedAt: {
        type: ["string", "null"],
        format: "date-time",
      },
    });

    const resolutionEvents = await eventsAfter(
      workspace,
      from,
      "comment.resolution_changed",
      alice.credentials,
    );
    expect(resolutionEvents).toHaveLength(2);
    const { reactions: _, ...eventRoot } = root;
    expect(resolutionEvents[0]).toMatchObject({
      type: "comment.resolution_changed",
      actor: { id: visitor.id, kind: "human" },
      subject: { type: "comment", id: root.id },
      taskId: task.id,
      projectId: project.id,
      data: {
        object: {
          ...eventRoot,
          resolvedById: visitor.id,
          resolvedAt: resolved.resolvedAt,
        },
        previous: { resolvedById: null, resolvedAt: null },
        mentions: expect.arrayContaining([coder.id, bob.id]),
      },
    });
    expect(resolutionEvents[1]).toMatchObject({
      type: "comment.resolution_changed",
      actor: { id: coder.id, kind: "agent" },
      data: {
        object: { id: root.id, resolvedById: null, resolvedAt: null },
        previous: {
          resolvedById: visitor.id,
          resolvedAt: resolved.resolvedAt,
        },
      },
    });

    await fanOut(database(workspace.pool));
    const bobInbox = await inboxOf(workspace, bob.credentials);
    expect(bobInbox).toHaveLength(notificationsBefore);
  });

  test("a progress update can be resolved, and replies, hand-off notes, and deleted root comments cannot", async () => {
    const { project, task } = await setupTeam();
    const coder = await addAgent(workspace, `prog${teams}`);
    await setMember(
      workspace,
      project.key,
      coder.id,
      "member",
      alice.credentials,
    );
    const coderToken = await agentToken(workspace, coder);

    const root = await comment(task.id, { body: "First question?" });
    const reply = await comment(
      task.id,
      { body: "Answer.", parentId: root.id },
      bob.credentials,
    );
    const progress = await comment(
      task.id,
      { body: "Checking.", type: "agent_progress" },
      coderToken,
    );
    const handoff = written(
      await patchTask(workspace, alice.credentials, task.id, {
        delegateId: bob.id,
        handoffNote: "Please review.",
      }),
    ).change?.handoff;
    if (!handoff) throw new Error("Expected handoff comment");

    expect((await resolveCall(progress.id, "resolve")).body).toMatchObject({
      resolvedById: bob.id,
    });
    for (const id of [reply.id, handoff.id]) {
      for (const action of ["resolve", "reopen"] as const) {
        refused(
          await resolveCall(id, action, alice.credentials),
          "comment-not-thread",
        );
      }
    }

    expect((await resolveCall(root.id, "resolve")).status).toBe(200);
    const deleted = await send(
      workspace.app,
      "DELETE",
      `/api/v1/comments/${root.id}`,
      { as: alice.credentials },
    );
    expect(deleted.status).toBe(204);

    const [deletedRoot, keptReply] = await timelineComments(task.id);
    expect(deletedRoot).toMatchObject({
      id: root.id,
      body: "",
      resolvedById: null,
      resolvedAt: null,
    });
    expect(deletedRoot?.deletedAt).not.toBeNull();
    expect(keptReply?.body).toBe("Answer.");

    for (const action of ["resolve", "reopen"] as const) {
      refused(
        await resolveCall(root.id, action, bob.credentials),
        "comment-deleted",
      );
    }

    await expect(
      workspace.pool.query(
        "UPDATE comment SET resolved_by_id = $1, resolved_at = now() WHERE id = $2",
        [bob.id, reply.id],
      ),
    ).rejects.toThrow(/comment_resolved_root_only/);
    await expect(
      workspace.pool.query(
        "UPDATE comment SET resolved_by_id = $1, resolved_at = now() WHERE id = $2",
        [bob.id, handoff.id],
      ),
    ).rejects.toThrow(/comment_resolved_root_only/);
  });

  test("scopes and unreadable tasks answer like editing a comment, and a comments:write key never receives comment text", async () => {
    const { task: privateTask } = await setupTeam("private");
    const { task: publicTask } = await setupTeam("public");
    const secretText = "Private author body that write-only keys cannot read.";
    const privateRoot = await comment(privateTask.id, { body: secretText });
    const publicRoot = await comment(publicTask.id, { body: "Public." });

    const outsider = await person(workspace, `out${teams}`);
    const unjoinedAdmin = await adminWhoIsNotAnOwner(workspace, `adm${teams}`);
    const unjoinedAgent = await addAgent(workspace, `agt${teams}`);
    const unjoinedAgentToken = await agentToken(workspace, unjoinedAgent);
    const tasksOnly = await personalToken(workspace, alice.credentials, [
      "read",
      "tasks:write",
    ]);
    const commentsOnly = await personalToken(workspace, bob.credentials, [
      "comments:write",
    ]);
    const visitorKey = await personalToken(workspace, outsider.credentials, [
      "read",
      "comments:write",
    ]);

    refused(
      await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${privateTask.id}/comments`,
        { as: commentsOnly },
      ),
      "forbidden",
    );
    refused(
      await resolveCall(privateRoot.id, "resolve", tasksOnly),
      "forbidden",
    );
    refused(
      await resolveCall(privateRoot.id, "resolve", outsider.credentials),
      "not-found",
    );
    refused(
      await resolveCall(privateRoot.id, "resolve", unjoinedAdmin.credentials),
      "not-found",
    );
    refused(
      await resolveCall(publicRoot.id, "resolve", unjoinedAgentToken),
      "not-found",
    );
    refused(
      await resolveCall(publicRoot.id, "resolve", visitorKey),
      "not-found",
    );

    const writeOnlyResolve = await resolveCall(
      privateRoot.id,
      "resolve",
      commentsOnly,
    );
    const writeOnlyRepeat = await resolveCall(
      privateRoot.id,
      "resolve",
      commentsOnly,
    );
    const writeOnlyReopen = await resolveCall(
      privateRoot.id,
      "reopen",
      commentsOnly,
    );
    const writeOnlyReopenRepeat = await resolveCall(
      privateRoot.id,
      "reopen",
      commentsOnly,
    );
    for (const answer of [
      writeOnlyResolve,
      writeOnlyRepeat,
      writeOnlyReopen,
      writeOnlyReopenRepeat,
    ]) {
      expect(answer.status, answer.text).toBe(200);
      expect(Object.keys(answer.body as object).sort()).toEqual([
        "id",
        "resolvedAt",
        "resolvedById",
      ]);
      expect(answer.text).not.toContain(secretText);
    }
    expect(CommentResolution.parse(writeOnlyResolve.body)).toMatchObject({
      id: privateRoot.id,
      resolvedById: bob.id,
    });
    expect(writeOnlyReopen.body).toEqual({
      id: privateRoot.id,
      resolvedById: null,
      resolvedAt: null,
    });
    expect(
      (await resolveCall(privateRoot.id, "resolve", workspace.admin)).status,
    ).toBe(404);
  });

  test("save_comment over MCP resolves and reopens a root thread with resolution fields only and refuses mixed arguments", async () => {
    const { task } = await setupTeam();
    const secretText = "Can we close this confidential thread?";
    const root = await comment(task.id, { body: secretText });
    const token = await personalToken(workspace, bob.credentials, [
      "comments:write",
    ]);
    const callSaveComment = async (args: Record<string, unknown>) => {
      const response = await postMcp(
        workspace.app,
        "/mcp",
        token,
        toolCall("save_comment", args),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result: {
          isError?: boolean;
          structuredContent?: unknown;
          content?: { text?: string }[];
        };
      };
      return body.result;
    };

    const resolved = await callSaveComment({ id: root.id, resolved: true });
    expect(resolved.isError).toBeFalsy();
    expect(Object.keys(resolved.structuredContent as object).sort()).toEqual([
      "id",
      "resolvedAt",
      "resolvedById",
    ]);
    expect(JSON.stringify(resolved)).not.toContain(secretText);
    expect(CommentResolution.parse(resolved.structuredContent)).toMatchObject({
      id: root.id,
      resolvedById: bob.id,
    });

    const reopened = await callSaveComment({ id: root.id, resolved: false });
    expect(reopened.isError).toBeFalsy();
    expect(reopened.structuredContent).toEqual({
      id: root.id,
      resolvedById: null,
      resolvedAt: null,
    });

    for (const invalidArgs of [
      { taskId: task.identifier, body: "New", resolved: true },
      { id: root.id, body: "Edit", resolved: true },
      { id: root.id, ifMatch: root.createdAt, resolved: true },
      { id: root.id, idempotencyKey: "k1", resolved: true },
    ]) {
      const bad = await callSaveComment(invalidArgs);
      expect(bad.isError).toBe(true);
    }
  });

  test("webhook delivery reaches a mentioned agent, skips an unmentioned agent holding the task, and matches the unknown-event envelope", async () => {
    const { project, task } = await setupTeam("private");
    await joinAsOwner(workspace, project.key);
    const mentionedAgent = await addAgent(workspace, `ment${teams}`);
    const otherAgent = await addAgent(workspace, `idle${teams}`);
    for (const agent of [mentionedAgent, otherAgent]) {
      await setMember(
        workspace,
        project.key,
        agent.id,
        "member",
        alice.credentials,
      );
    }
    written(
      await patchTask(workspace, alice.credentials, task.id, {
        assigneeId: otherAgent.id,
      }),
    );
    const receiver = await startReceiver();
    const mentionedHook = await send(
      workspace.app,
      "PUT",
      `/api/v1/agents/${mentionedAgent.id}/webhook`,
      { as: workspace.admin, body: { url: `${receiver.url}/mentioned` } },
    );
    expect(mentionedHook.status).toBe(201);
    const mentionedSecret = (mentionedHook.body as { secret: string }).secret;

    const otherHook = await send(
      workspace.app,
      "PUT",
      `/api/v1/agents/${otherAgent.id}/webhook`,
      { as: workspace.admin, body: { url: `${receiver.url}/other` } },
    );
    expect(otherHook.status).toBe(201);

    const root = await comment(task.id, {
      body: `Check with @ment${teams} before shipping.`,
    });
    await dispatchOnce(dispatcherFor(workspace));
    const beforeCount = receiver.received.length;

    expect(
      (await resolveCall(root.id, "resolve", bob.credentials)).status,
    ).toBe(200);
    await dispatchOnce(dispatcherFor(workspace));

    const newDeliveries = receiver.received.slice(beforeCount);
    expect(newDeliveries.map((d) => d.path)).toEqual(["/hook/mentioned"]);
    const delivery = newDeliveries[0];
    if (!delivery) throw new Error("Expected webhook delivery");

    const headers = Object.fromEntries(
      Object.entries(delivery.headers).flatMap(([k, v]) =>
        typeof v === "string" ? [[k, v]] : [],
      ),
    );
    const parsed = readWebhook(delivery.body, headers, mentionedSecret);
    expect(parsed).toMatchObject({
      known: true,
      event: { type: "comment.resolution_changed" },
    });

    const ReleasedTypes = z.object({
      type: z.literal(
        Event.options
          .map(({ shape }) => shape.type.value)
          .filter((type) => type !== "comment.resolution_changed"),
      ),
    });
    const UnknownEnvelope = WebhookPingEvent.extend({
      type: z.string(),
      subject: WebhookPingEvent.shape.subject.extend({ type: z.string() }),
      data: z.unknown(),
    });
    const rawPayload = JSON.parse(delivery.body);
    expect(ReleasedTypes.safeParse(rawPayload).success).toBe(false);
    expect(UnknownEnvelope.parse(rawPayload)).toMatchObject({
      type: "comment.resolution_changed",
      subject: { type: "comment", id: root.id },
      taskId: task.id,
      projectId: project.id,
    });
  });

  test("race: resolving while a reply is posted keeps both the reply and the resolution", async () => {
    const { task } = await setupTeam();
    const root = await comment(task.id, { body: "Ready for release?" });
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM comment WHERE id = $1 FOR UPDATE", [root.id]);

    const [resolved, replied] = await runInLockOrder(
      workspace,
      gate,
      () => resolveCall(root.id, "resolve", bob.credentials),
      () =>
        postComment(
          task.id,
          { body: "Yes, ship it.", parentId: root.id },
          alice.credentials,
        ),
    );
    expect(resolved.status, resolved.text).toBe(200);
    expect(replied.status, replied.text).toBe(201);
    const items = await timelineComments(task.id);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: root.id, resolvedById: bob.id });
    expect(items[1]).toMatchObject({
      parentId: root.id,
      body: "Yes, ship it.",
    });
  }, 30_000);

  test.each(["delete-first", "resolve-first"] as const)(
    "race: resolving against deleting the root comment (%s) never leaves a deleted comment resolved",
    async (order) => {
      const { task } = await setupTeam();
      const root = await comment(task.id, { body: "Temporary question" });
      await comment(
        task.id,
        { body: "Still readable reply.", parentId: root.id },
        bob.credentials,
      );
      const gate = await heldTransaction(workspace);
      await gate.query("SELECT FROM comment WHERE id = $1 FOR UPDATE", [
        root.id,
      ]);

      const deleteRoot = () =>
        send(workspace.app, "DELETE", `/api/v1/comments/${root.id}`, {
          as: alice.credentials,
        });
      const resolveRoot = () =>
        resolveCall(root.id, "resolve", bob.credentials);

      const [first, second] =
        order === "delete-first"
          ? await runInLockOrder(workspace, gate, deleteRoot, resolveRoot)
          : await runInLockOrder(workspace, gate, resolveRoot, deleteRoot);

      if (order === "delete-first") {
        expect(first.status).toBe(204);
        refused(second, "comment-deleted");
      } else {
        expect(first.status).toBe(200);
        expect(second.status).toBe(204);
      }

      const [storedRoot, storedReply] = await timelineComments(task.id);
      expect(storedRoot).toMatchObject({
        id: root.id,
        body: "",
        resolvedById: null,
        resolvedAt: null,
      });
      expect(storedRoot?.deletedAt).not.toBeNull();
      expect(storedReply?.body).toBe("Still readable reply.");
    },
    30_000,
  );

  test("race: two people resolving at the same time record the first resolver and append one event", async () => {
    const { task } = await setupTeam();
    const root = await comment(task.id, { body: "Who resolves first?" });
    const from = await lastSeq(workspace);
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM comment WHERE id = $1 FOR UPDATE", [root.id]);

    const [first, second] = await runInLockOrder(
      workspace,
      gate,
      () => resolveCall(root.id, "resolve", alice.credentials),
      () => resolveCall(root.id, "resolve", bob.credentials),
    );
    expect(first.status, first.text).toBe(200);
    expect(second.status, second.text).toBe(200);
    const winner = CommentResolution.parse(first.body);
    expect(winner.resolvedById).toBe(alice.id);
    expect(CommentResolution.parse(second.body)).toEqual(winner);

    const events = await eventsAfter(
      workspace,
      from,
      "comment.resolution_changed",
      alice.credentials,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.actor.id).toBe(alice.id);
  }, 30_000);

  test("race: a caller removed from the team while resolve waits gets 404 and changes nothing", async () => {
    const { project, task } = await setupTeam("private");
    const departing = await person(workspace, `leave${teams}`);
    await setMember(
      workspace,
      project.key,
      departing.id,
      "member",
      alice.credentials,
    );
    const root = await comment(task.id, { body: "Hold the door." });

    const attempt = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`DELETE FROM project_member WHERE project_id = ${project.id} AND actor_id = ${departing.id}`,
        ),
      request: () => resolveCall(root.id, "resolve", departing.credentials),
    });
    refused(attempt, "not-found");
    const [stored] = await timelineComments(task.id);
    expect(stored).toMatchObject({
      id: root.id,
      resolvedById: null,
      resolvedAt: null,
    });
  }, 30_000);
});
