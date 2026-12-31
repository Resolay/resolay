import {
  ActorSummary,
  inboxTabOf,
  Notification,
  NotificationType,
  page,
  type Task,
  UpdateNotification,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { fanOut, pruneExpired } from "../src/events/dispatcher.ts";
import { fanOutEventsAfter, inboxCap } from "../src/events/inbox.ts";
import { type Credentials, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  agentToken,
  createProject,
  joinAsOwner,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  holdTaskSummary,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  eventsOf,
  link,
  listTasks,
  newTask,
  patchTask,
  person,
  projectWithStatuses,
  refused,
  type TestProject,
  written,
} from "./task-fixtures.ts";

type Person = { credentials: Credentials; id: string };

type Team = {
  workspace: Workspace;
  project: TestProject;
  ada: Person;
  bob: Person;
  cal: Person;
  dan: Person;
};

async function team(): Promise<Team> {
  const workspace = await setUpWorkspace();
  const ada = await person(workspace, "ada");
  const bob = await person(workspace, "bob");
  const cal = await person(workspace, "cal");
  const dan = await person(workspace, "dan");
  const project = await projectWithStatuses(workspace, ada.credentials, "ENG");
  projectIds.set(workspace, project.id);
  await joinAsOwner(workspace, "ENG");
  await setMember(workspace, "ENG", bob.id);
  await setMember(workspace, "ENG", cal.id);
  return { workspace, project, ada, bob, cal, dan };
}

const projectIds = new WeakMap<Workspace, string>();

function engId(workspace: Workspace): string {
  const id = projectIds.get(workspace);
  if (!id) throw new Error("Set up the team first");
  return id;
}

const NotificationPage = page(Notification);

async function inbox(
  workspace: Workspace,
  as: Credentials,
  query = "",
): Promise<Notification[]> {
  await fanOut(database(workspace.pool));
  return readInbox(workspace, as, query);
}

async function readInbox(
  workspace: Workspace,
  as: Credentials,
  query = "",
): Promise<Notification[]> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/notifications?${query}`,
    { as },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return NotificationPage.parse(sent.body).data;
}

type Row = {
  type: NotificationType;
  task_id: string;
  read_at: Date | null;
  snoozed_until_at: Date | null;
  archived_at: Date | null;
};

async function rowsOf(workspace: Workspace, userId: string): Promise<Row[]> {
  await fanOut(database(workspace.pool));
  const { rows } = await workspace.pool.query<Row>(
    "SELECT type, task_id, read_at, snoozed_until_at, archived_at FROM notification WHERE user_id = $1 ORDER BY event_seq",
    [userId],
  );
  return rows;
}

async function typesOf(workspace: Workspace, userId: string) {
  return (await rowsOf(workspace, userId)).map((row) => row.type);
}

async function comment(
  workspace: Workspace,
  as: Credentials,
  ref: string,
  body: string,
  type: "comment" | "agent_progress" = "comment",
): Promise<{ id: string }> {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/tasks/${ref}/comments`,
    { as, body: { body, type } },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return sent.body as { id: string };
}

async function update(
  workspace: Workspace,
  as: Credentials,
  ref: string,
  body: Record<string, unknown>,
): Promise<Task> {
  return written(await patchTask(workspace, as, ref, body)).task;
}

async function agentMember(workspace: Workspace) {
  const created = await addAgent(workspace, "bot");
  await setMember(workspace, "ENG", created.id);
  return {
    id: created.id,
    credentials: await agentToken(workspace, created),
  };
}

function act(
  workspace: Workspace,
  as: Credentials,
  method: string,
  path: string,
  body?: unknown,
) {
  return send(workspace.app, method, path, {
    as,
    ...(body === undefined ? {} : { body }),
  });
}

describe("notification types", () => {
  test("taskAssignedToYou reaches the new assignee and taskUnassignedFromYou the previous one, never the writer", async () => {
    const { workspace, ada, bob, cal } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: bob.id,
    });
    await update(workspace, ada.credentials, task.id, { assigneeId: cal.id });
    expect(await typesOf(workspace, bob.id)).toEqual([
      "taskAssignedToYou",
      "taskUnassignedFromYou",
    ]);
    expect(await typesOf(workspace, cal.id)).toEqual(["taskAssignedToYou"]);
    expect(await typesOf(workspace, ada.id)).toEqual([]);
    const [shown] = await inbox(workspace, cal.credentials);
    expect(shown).toMatchObject({
      type: "taskAssignedToYou",
      category: "assignments",
      actor: { id: ada.id, handle: "ada" },
      task: { id: task.id, title: "Export" },
      comment: null,
      readAt: null,
    });
  });

  test("taskDelegatedToYou reaches the new delegate, and taskReturnedToYou the assignee when the delegate hands back with a note", async () => {
    const { workspace, ada, bob, cal } = await team();
    const task = await newTask(workspace, bob.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: bob.id,
    });
    await update(workspace, bob.credentials, task.id, { delegateId: cal.id });
    expect(await typesOf(workspace, cal.id)).toEqual(["taskDelegatedToYou"]);
    await update(workspace, cal.credentials, task.id, {
      delegateId: null,
      handoffNote: "Done on my side, @ada please review",
    });
    expect(await typesOf(workspace, bob.id)).toEqual(["taskReturnedToYou"]);
    expect(await typesOf(workspace, ada.id)).toEqual(["taskCommentMention"]);
  });

  test("a hand-off note notifies no subscriber as a new comment", async () => {
    const { workspace, ada, bob, cal } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: bob.id,
    });
    await update(workspace, bob.credentials, task.id, {
      delegateId: cal.id,
      handoffNote: "Over to you",
    });
    expect(await typesOf(workspace, ada.id)).toEqual([]);
  });

  test("taskMention reaches people newly mentioned in the description, once", async () => {
    const { workspace, ada, bob, cal } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      description: "Ask @bob",
    });
    await update(workspace, ada.credentials, task.id, {
      description: "Ask @bob and @cal",
    });
    await update(workspace, ada.credentials, task.id, { title: "Export v2" });
    expect(await typesOf(workspace, bob.id)).toEqual(["taskMention"]);
    expect(await typesOf(workspace, cal.id)).toEqual(["taskMention"]);
    const [shown] = await inbox(workspace, cal.credentials);
    expect(shown).toMatchObject({ category: "mentions", comment: null });
  });

  test("taskCommentMention reaches the people a comment mentions, with an excerpt of the comment", async () => {
    const { workspace, ada, cal } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    const body = `@cal ${"x".repeat(600)}`;
    await comment(workspace, ada.credentials, task.id, body);
    expect(await typesOf(workspace, cal.id)).toEqual(["taskCommentMention"]);
    const [shown] = await inbox(workspace, cal.credentials);
    expect(shown?.comment?.excerpt).toBe(body.slice(0, 500));
  });

  test("a notification carries the comment as Markdown and as text on one line, and neither once the comment is deleted", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    const shownFor = async (body: string) => {
      const posted = await comment(workspace, bob.credentials, task.id, body);
      const [shown] = await inbox(workspace, ada.credentials);
      return { id: posted.id, comment: shown?.comment };
    };
    const body = "**Done**, see [notes](https://a.example)\n\n- `one`\n- two";
    const marked = await shownFor(body);
    expect(marked.comment).toMatchObject({
      excerpt: body,
      text: "Done, see notes one two",
    });
    const long = await shownFor("😀".repeat(201));
    expect(long.comment?.text).toBe(`${"😀".repeat(199)}…`);
    const hidden = await shownFor("<!-- hidden -->");
    expect(hidden.comment?.text).toBe("");
    const last = await shownFor(body);
    const deleted = await send(
      workspace.app,
      "DELETE",
      `/api/v1/comments/${last.id}`,
      { as: bob.credentials },
    );
    expect(deleted.status).toBeLessThan(300);
    const [shown] = await inbox(workspace, ada.credentials);
    expect(shown?.comment).toMatchObject({ excerpt: "", text: "" });
  });

  test("taskNewComment reaches subscribers for an ordinary comment, not for agent progress", async () => {
    const { workspace, ada, bob } = await team();
    const bot = await agentMember(workspace);
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "Looks good");
    await comment(
      workspace,
      bot.credentials,
      task.id,
      "Step 1 of 3",
      "agent_progress",
    );
    expect(await typesOf(workspace, ada.id)).toEqual(["taskNewComment"]);
    expect(await typesOf(workspace, bob.id)).toEqual([]);
    const [shown] = await inbox(workspace, ada.credentials);
    expect(shown).toMatchObject({
      category: "commentsAndReplies",
      comment: { excerpt: "Looks good" },
    });
  });

  test("taskStatusChanged reaches subscribers when the task is completed or canceled, not on other status changes", async () => {
    const { workspace, project, ada, bob } = await team();
    const done = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Done one",
    });
    const dropped = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Dropped one",
    });
    await update(workspace, bob.credentials, done.id, {
      statusId: project.statuses.started,
    });
    await update(workspace, bob.credentials, done.id, {
      statusId: project.statuses.done,
    });
    await update(workspace, bob.credentials, dropped.id, {
      statusId: project.statuses.canceled,
    });
    expect(await rowsOf(workspace, ada.id)).toMatchObject([
      { type: "taskStatusChanged", task_id: done.id },
      { type: "taskStatusChanged", task_id: dropped.id },
    ]);
  });

  test("taskPriorityUrgent reaches subscribers when the priority becomes urgent, and no other priority notifies", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await update(workspace, bob.credentials, task.id, { priority: 2 });
    await update(workspace, bob.credentials, task.id, { priority: 1 });
    expect(await typesOf(workspace, ada.id)).toEqual(["taskPriorityUrgent"]);
    const [urgent] = await inbox(workspace, ada.credentials);
    expect(urgent).toMatchObject({
      task: { id: task.id },
      inboxTab: "priority",
      readAt: null,
    });
    const tabAction = (action: string, inboxTab: string) =>
      act(
        workspace,
        ada.credentials,
        "POST",
        `/api/v1/notifications/${action}`,
        {
          upToId: urgent?.id,
          inboxTab,
        },
      );
    expect((await tabAction("read-all", "priority")).status).toBe(204);
    expect((await tabAction("archive-read", "other")).status).toBe(204);
    expect(await inbox(workspace, ada.credentials)).toHaveLength(1);
    expect((await tabAction("archive-read", "priority")).status).toBe(204);
    expect(await inbox(workspace, ada.credentials)).toEqual([]);
  });

  test("taskUnblocked reaches the subscribers of the task that no longer waits", async () => {
    const { workspace, project, ada, bob } = await team();
    const blocked = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Blocked",
    });
    const blocker = await newTask(workspace, bob.credentials, {
      projectId: engId(workspace),
      title: "Blocker",
    });
    expect(
      (await link(workspace, ada.credentials, blocked.id, blocker.id)).status,
    ).toBe(201);
    await update(workspace, bob.credentials, blocker.id, {
      statusId: project.statuses.done,
    });
    expect(await rowsOf(workspace, ada.id)).toMatchObject([
      { type: "taskUnblocked", task_id: blocked.id },
    ]);
  });
});

describe("description mentions in task events", () => {
  test("task.created lists the description's mentions, and task.updated lists only new ones and only when the description changes", async () => {
    const { workspace, ada, bob, cal } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      description: "@bob",
    });
    await update(workspace, ada.credentials, task.id, {
      description: "@bob @cal",
    });
    await update(workspace, ada.credentials, task.id, { title: "Export v2" });
    const events = await eventsOf(workspace, task.id);
    expect(
      events
        .filter(
          (each) =>
            each.type === "task.created" || each.type === "task.updated",
        )
        .map((each) =>
          "mentions" in each.data ? each.data.mentions : "absent",
        ),
    ).toEqual([[bob.id], [cal.id], "absent"]);
  });
});

describe("who is never notified", () => {
  test("an agent is never notified, whether assigned, delegated, or mentioned", async () => {
    const { workspace, ada } = await team();
    const bot = await agentMember(workspace);
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: ada.id,
      delegateId: bot.id,
      description: "@bot",
    });
    await comment(workspace, ada.credentials, task.id, "@bot go");
    expect(await typesOf(workspace, bot.id)).toEqual([]);
    const sent = await act(
      workspace,
      ada.credentials,
      "GET",
      `/api/v1/tasks/${task.id}/subscribers`,
    );
    expect(
      page(ActorSummary)
        .parse(sent.body)
        .data.map((each) => each.id),
    ).toEqual([ada.id]);
  });

  test("someone who cannot read the project is neither notified nor subscribed when mentioned", async () => {
    const { workspace, ada, dan } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      description: "@dan",
    });
    await comment(workspace, ada.credentials, task.id, "@dan look");
    expect(await typesOf(workspace, dan.id)).toEqual([]);
    expect(
      (await listTasks(workspace, dan.credentials, "subscriber=me")).data,
    ).toEqual([]);
  });

  test("a subscriber who left the project keeps the subscription and gets no notification", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, bob.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    const removed = await act(
      workspace,
      workspace.admin,
      "DELETE",
      `/api/v1/projects/ENG/members/${bob.id}`,
    );
    expect(removed.status).toBe(204);
    await comment(workspace, ada.credentials, task.id, "Still here?");
    expect(await typesOf(workspace, bob.id)).toEqual([]);
    const { rows } = await workspace.pool.query(
      "SELECT 1 FROM task_subscriber WHERE task_id = $1 AND user_id = $2",
      [task.id, bob.id],
    );
    expect(rows).toHaveLength(1);
  });

  test("a hand-back by the server notifies the assignee with no actor", async () => {
    const { workspace, ada, bob, cal } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: bob.id,
      delegateId: cal.id,
    });
    await act(
      workspace,
      workspace.admin,
      "DELETE",
      `/api/v1/projects/ENG/members/${cal.id}`,
    );
    const shown = await inbox(workspace, bob.credentials);
    expect(shown).toMatchObject([
      { type: "taskReturnedToYou", actor: null, task: { id: task.id } },
    ]);
  });
});

describe("one notification per recipient per task per write", () => {
  test("a write that assigns a person and completes the task sends that person only taskAssignedToYou", async () => {
    const { workspace, project, ada, bob, cal } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: cal.id,
    });
    await update(workspace, ada.credentials, task.id, {
      assigneeId: bob.id,
      statusId: project.statuses.done,
    });
    expect(await typesOf(workspace, bob.id)).toEqual(["taskAssignedToYou"]);
    expect(await typesOf(workspace, cal.id)).toEqual([
      "taskAssignedToYou",
      "taskUnassignedFromYou",
    ]);
  });

  test("a comment that mentions a subscriber sends them taskCommentMention only", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "@ada see this");
    expect(await typesOf(workspace, ada.id)).toEqual(["taskCommentMention"]);
  });
});

describe("comment authors", () => {
  async function subscriberHandles(
    workspace: Workspace,
    as: Credentials,
    taskId: string,
  ): Promise<string[]> {
    const sent = await act(
      workspace,
      as,
      "GET",
      `/api/v1/tasks/${taskId}/subscribers`,
    );
    expect(sent.status).toBe(200);
    return page(ActorSummary)
      .parse(sent.body)
      .data.map((each) => each.handle)
      .sort();
  }

  test("a person who comments becomes a subscriber of the task, a hand-off note included", async () => {
    const { workspace, ada, bob, cal } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: ada.id,
    });
    await comment(workspace, bob.credentials, task.id, "Looks good");
    await update(workspace, ada.credentials, task.id, {
      assigneeId: ada.id,
      delegateId: bob.id,
    });
    await update(workspace, bob.credentials, task.id, {
      delegateId: null,
      handoffNote: "Done",
    });
    await act(
      workspace,
      cal.credentials,
      "PUT",
      `/api/v1/tasks/${task.id}/subscribers/me`,
    );
    await act(
      workspace,
      cal.credentials,
      "DELETE",
      `/api/v1/tasks/${task.id}/subscribers/me`,
    );
    expect(
      await subscriberHandles(workspace, ada.credentials, task.id),
    ).toEqual(["ada", "bob"]);
    const handoffOnly = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Hand-off only",
      assigneeId: ada.id,
      delegateId: bob.id,
    });
    await act(
      workspace,
      bob.credentials,
      "DELETE",
      `/api/v1/tasks/${handoffOnly.id}/subscribers/me`,
    );
    await update(workspace, bob.credentials, handoffOnly.id, {
      delegateId: null,
      handoffNote: "Back to you",
    });
    expect(
      await subscriberHandles(workspace, ada.credentials, handoffOnly.id),
    ).toEqual(["ada", "bob"]);
  });

  test("an agent that comments is not subscribed", async () => {
    const { workspace, ada } = await team();
    const bot = await agentMember(workspace);
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bot.credentials, task.id, "Picked this up");
    await comment(
      workspace,
      bot.credentials,
      task.id,
      "Step 1",
      "agent_progress",
    );
    expect(
      await subscriberHandles(workspace, ada.credentials, task.id),
    ).toEqual(["ada"]);
  });

  test("a person who commented gets taskNewComment for later comments by others", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "First thoughts");
    await comment(workspace, ada.credentials, task.id, "Thanks");
    expect(await typesOf(workspace, bob.id)).toEqual(["taskNewComment"]);
  });

  test("a person who comments gets no notification for their own comment", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "One");
    await comment(workspace, bob.credentials, task.id, "Two, @bob noted");
    expect(await typesOf(workspace, bob.id)).toEqual([]);
  });
});

describe("subscriptions", () => {
  test("a handle in code neither notifies nor subscribes in a description, a comment, or a hand-off note, until it leaves the code", async () => {
    const { workspace, ada, bob, cal } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      description: "Install `@cal`",
    });
    await comment(workspace, ada.credentials, task.id, "```\n@cal\n```");
    await update(workspace, ada.credentials, task.id, {
      assigneeId: bob.id,
      handoffNote: "Use `@cal`",
    });
    const subscribers = async () => {
      const path = `/api/v1/tasks/${task.id}/subscribers`;
      const sent = await act(workspace, ada.credentials, "GET", path);
      return page(ActorSummary)
        .parse(sent.body)
        .data.map((each) => each.handle)
        .sort();
    };
    expect(await typesOf(workspace, cal.id)).toEqual([]);
    expect(await subscribers()).toEqual(["ada", "bob"]);

    await update(workspace, ada.credentials, task.id, {
      description: "Install `@cal` with @cal",
    });
    expect(await typesOf(workspace, cal.id)).toEqual(["taskMention"]);
    expect(await subscribers()).toEqual(["ada", "bob", "cal"]);
  });

  test("the creator, assignee, delegate, and people mentioned are subscribed by the write itself", async () => {
    const { workspace, ada, bob, cal } = await team();
    const eve = await person(workspace, "eve");
    await setMember(workspace, "ENG", eve.id);
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: bob.id,
      delegateId: cal.id,
      description: "@eve",
    });
    const sent = await act(
      workspace,
      ada.credentials,
      "GET",
      `/api/v1/tasks/${task.id}/subscribers`,
    );
    expect(sent.status).toBe(200);
    expect(
      page(ActorSummary)
        .parse(sent.body)
        .data.map((each) => each.handle)
        .sort(),
    ).toEqual(["ada", "bob", "cal", "eve"]);
  });

  test("a member subscribes themselves or another member and ends their own subscription, and both are idempotent", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    const path = `/api/v1/tasks/${task.id}/subscribers`;
    const subscribedTasks = async () =>
      (await listTasks(workspace, bob.credentials, "subscriber=me")).data.map(
        (each) => each.id,
      );
    for (const [by, named] of [
      [bob, "me"],
      [ada, bob.id],
    ] as const) {
      for (let round = 0; round < 2; round++) {
        expect(
          (await act(workspace, by.credentials, "PUT", `${path}/${named}`))
            .status,
        ).toBe(204);
      }
      expect(await subscribedTasks()).toEqual([task.id]);
      for (const own of [named, bob.id.toUpperCase()]) {
        expect(
          (await act(workspace, bob.credentials, "DELETE", `${path}/${own}`))
            .status,
        ).toBe(204);
        expect(await subscribedTasks()).toEqual([]);
      }
    }
  });

  test("members, agents, Team admins and workspace admins cannot end the subscription of someone else", async () => {
    const { workspace, ada, bob, cal, dan } = await team();
    const bot = await agentMember(workspace);
    const eve = await person(workspace, "eve");
    await setMember(workspace, "ENG", eve.id, "admin");
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: bob.id,
    });
    const path = `/api/v1/tasks/${task.id}/subscribers`;
    const adminKey = await personalToken(workspace, workspace.admin, [
      "tasks:write",
      "admin",
    ]);
    for (const other of [
      cal.credentials,
      bot.credentials,
      eve.credentials,
      workspace.admin,
      adminKey,
    ]) {
      refused(
        await act(workspace, other, "DELETE", `${path}/${bob.id}`),
        "forbidden",
      );
    }
    refused(
      await act(workspace, dan.credentials, "DELETE", `${path}/${bob.id}`),
      "not-found",
    );
    expect(
      (await listTasks(workspace, bob.credentials, "subscriber=me")).data,
    ).toHaveLength(1);
    for (const own of ["me", bot.id]) {
      expect(
        (await act(workspace, bot.credentials, "DELETE", `${path}/${own}`))
          .status,
      ).toBe(204);
    }
  });

  test("subscribing a person outside the project or an agent is refused, and subscribing creates no event", async () => {
    const { workspace, ada, dan } = await team();
    const bot = await agentMember(workspace);
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    const before = await workspace.pool.query(
      "SELECT max(seq) AS seq FROM event",
    );
    const path = `/api/v1/tasks/${task.id}/subscribers`;
    refused(
      await act(workspace, ada.credentials, "PUT", `${path}/${dan.id}`),
      "actor-not-member",
    );
    refused(
      await act(workspace, ada.credentials, "PUT", `${path}/${bot.id}`),
      "actor-not-eligible",
    );
    refused(
      await act(workspace, bot.credentials, "PUT", `${path}/me`),
      "actor-not-eligible",
    );
    refused(
      await act(workspace, dan.credentials, "PUT", `${path}/me`),
      "not-found",
    );
    expect(
      (await act(workspace, ada.credentials, "PUT", `${path}/me`)).status,
    ).toBe(204);
    const after = await workspace.pool.query(
      "SELECT max(seq) AS seq FROM event",
    );
    expect(after.rows).toEqual(before.rows);
  });

  test("workspace owners and admins must join a private team before they can be subscribed", async () => {
    const { workspace, ada } = await team();
    const owner = await addUser(workspace, "olga", "admin");
    const admin = await addUser(
      workspace,
      "abel",
      "admin",
      "abel@example.test",
      false,
    );
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    const path = `/api/v1/tasks/${task.id}/subscribers`;
    const subscribed = await act(
      workspace,
      ada.credentials,
      "PUT",
      `${path}/${owner.id}`,
    );
    refused(subscribed, "actor-not-member");
    refused(
      await act(workspace, ada.credentials, "PUT", `${path}/${admin.id}`),
      "actor-not-member",
    );
    const listed = await act(workspace, ada.credentials, "GET", path);
    expect(
      page(ActorSummary)
        .parse(listed.body)
        .data.map(({ id }) => id),
    ).toEqual([ada.id]);
  });

  test("an unsubscribed person is subscribed again by a later mention", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      description: "@bob",
    });
    await act(
      workspace,
      bob.credentials,
      "DELETE",
      `/api/v1/tasks/${task.id}/subscribers/me`,
    );
    await comment(workspace, ada.credentials, task.id, "plain update");
    await comment(workspace, ada.credentials, task.id, "@bob again");
    await comment(workspace, ada.credentials, task.id, "another update");
    expect(await typesOf(workspace, bob.id)).toEqual([
      "taskMention",
      "taskCommentMention",
      "taskNewComment",
    ]);
  });

  test("the subscriber list leaves out subscribers who can no longer read the task", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, bob.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await act(
      workspace,
      workspace.admin,
      "DELETE",
      `/api/v1/projects/ENG/members/${bob.id}`,
    );
    const sent = await act(
      workspace,
      ada.credentials,
      "GET",
      `/api/v1/tasks/${task.id}/subscribers`,
    );
    expect(page(ActorSummary).parse(sent.body).data).toEqual([]);
  });
});

const inTokyo = (instant: Date) =>
  new Date(instant.getTime() + 9 * 3_600_000)
    .toISOString()
    .replace("Z", "+09:00");

describe("the inbox", () => {
  test("the inbox shows one item per task, the newest notification, newest task first", async () => {
    const { workspace, ada, bob } = await team();
    const first = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "First",
    });
    const second = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Second",
    });
    await comment(workspace, bob.credentials, first.id, "one");
    await comment(workspace, bob.credentials, second.id, "two");
    await comment(workspace, bob.credentials, first.id, "three");
    const shown = await inbox(workspace, ada.credentials);
    expect(
      shown.map((each) => [each.task.title, each.comment?.excerpt]),
    ).toEqual([
      ["First", "three"],
      ["Second", "two"],
    ]);
  });

  test("the inbox pages with a cursor", async () => {
    const { workspace, ada, bob } = await team();
    for (const title of ["One", "Two", "Three"]) {
      const task = await newTask(workspace, ada.credentials, {
        projectId: engId(workspace),
        title,
      });
      await comment(workspace, bob.credentials, task.id, title);
    }
    await fanOut(database(workspace.pool));
    const first = NotificationPage.parse(
      (
        await act(
          workspace,
          ada.credentials,
          "GET",
          "/api/v1/notifications?limit=2",
        )
      ).body,
    );
    const second = NotificationPage.parse(
      (
        await act(
          workspace,
          ada.credentials,
          "GET",
          `/api/v1/notifications?limit=2&cursor=${first.nextCursor}`,
        )
      ).body,
    );
    expect(
      [...first.data, ...second.data].map((each) => each.task.title),
    ).toEqual(["Three", "Two", "One"]);
    expect(second.nextCursor).toBeNull();
  });

  test("paging and marking all read go on from a notification whose team the reader left", async () => {
    const { workspace, ada, bob } = await team();
    const ops = await createProject(workspace, ada.credentials, "OPS");
    await setMember(workspace, "OPS", bob.id, "member", ada.credentials);
    for (const [projectId, title] of [
      [engId(workspace), "Older"],
      [ops.id, "Hidden"],
    ]) {
      await newTask(workspace, ada.credentials, {
        projectId,
        title,
        assigneeId: bob.id,
      });
    }
    const read = async (query: string) =>
      NotificationPage.parse(
        (
          await act(
            workspace,
            bob.credentials,
            "GET",
            `/api/v1/notifications?${query}`,
          )
        ).body,
      );
    await fanOut(database(workspace.pool));
    const first = await read("limit=1");
    expect(first.data.map((each) => each.task.title)).toEqual(["Hidden"]);
    await act(
      workspace,
      ada.credentials,
      "DELETE",
      `/api/v1/projects/OPS/members/${bob.id}`,
    );
    const next = await read(`limit=1&cursor=${first.nextCursor}`);
    expect(next.data.map((each) => each.task.title)).toEqual(["Older"]);
    const marked = await act(
      workspace,
      bob.credentials,
      "POST",
      "/api/v1/notifications/read-all",
      { upToId: first.data[0]?.id },
    );
    expect(marked.status).toBe(204);
    expect((await read("unreadOnly=true")).data).toEqual([]);
  });

  test("marking read and unread changes the whole group, and unreadOnly keeps unread groups", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "one");
    await comment(workspace, bob.credentials, task.id, "two");
    const [shown] = await inbox(workspace, ada.credentials);
    const read = await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${shown?.id}`,
      { read: true },
    );
    expect(Notification.parse(read.body).readAt).not.toBeNull();
    expect(
      (await rowsOf(workspace, ada.id)).every((row) => row.read_at !== null),
    ).toBe(true);
    expect(await inbox(workspace, ada.credentials, "unreadOnly=true")).toEqual(
      [],
    );
    await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${shown?.id}`,
      { read: false },
    );
    expect(
      await inbox(workspace, ada.credentials, "unreadOnly=true"),
    ).toHaveLength(1);
  });

  test("each type alone puts its group in its tab", async () => {
    const { workspace, project, ada } = await team();
    await workspace.pool.query(
      `INSERT INTO task_alias (project_id, number, task_id)
       SELECT $1, n, uuidv7() FROM generate_series(1, $2::int) AS n`,
      [project.id, NotificationType.options.length],
    );
    await workspace.pool.query(
      `INSERT INTO task (id, project_id, number, title, status_id, creator_id)
       SELECT task_id, project_id, number, ($2::text[])[number], $3, $4 FROM task_alias WHERE project_id = $1`,
      [project.id, NotificationType.options, project.statuses.started, ada.id],
    );
    await workspace.pool.query(
      `INSERT INTO notification (user_id, event_seq, type, task_id, created_at)
       SELECT $2, number, title, id, now() FROM task WHERE project_id = $1`,
      [project.id, ada.id],
    );
    const shown = await inbox(workspace, ada.credentials);
    expect(
      Object.fromEntries(shown.map((each) => [each.type, each.inboxTab])),
    ).toEqual(inboxTabOf);
  });

  test("a group with a mention stays in the priority tab after a comment, a read and a snooze, until the mention is archived", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "@ada one");
    const [mention] = await inbox(workspace, ada.credentials);
    const path = `/api/v1/notifications/${mention?.id}`;
    const patched = async (body: unknown) =>
      Notification.parse(
        (await act(workspace, ada.credentials, "PATCH", path, body)).body,
      ).inboxTab;
    expect(await patched({ read: true })).toBe("priority");
    expect(
      await patched({
        snoozedUntilAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    ).toBe("priority");
    await comment(workspace, bob.credentials, task.id, "two");
    expect(await inbox(workspace, ada.credentials)).toMatchObject([
      { type: "taskNewComment", inboxTab: "priority" },
    ]);
    await act(workspace, ada.credentials, "POST", `${path}/archive`);
    expect(await inbox(workspace, ada.credentials)).toMatchObject([
      { type: "taskNewComment", inboxTab: "other" },
    ]);
  });

  test("a group previews the newest unread mention separately from its latest notification", async () => {
    const { workspace, ada, bob, cal } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    const write = (by: Person, body: string) =>
      comment(workspace, by.credentials, task.id, body);
    const shown = async () => (await inbox(workspace, ada.credentials))[0];
    await write(bob, "The venue is booked.");
    expect(await shown()).toMatchObject({ readAt: null, unreadMention: false });
    const first = await write(bob, "@ada which venue?");
    const second = await write(cal, "@ada **which date?**");
    const latest = await write(bob, "The hall is free.");
    const newest = await shown();
    expect(newest).toMatchObject({
      type: "taskNewComment",
      actor: { id: bob.id },
      comment: { id: latest.id, excerpt: "The hall is free." },
      unreadMention: true,
      unreadMentionCommentId: first.id,
      mentionPreview: {
        actor: { id: cal.id },
        commentId: second.id,
        text: "@ada which date?",
      },
    });
    const path = `/api/v1/notifications/${newest?.id}`;
    await act(workspace, ada.credentials, "PATCH", path, { read: true });
    const read = await shown();
    expect(read).toMatchObject({
      id: newest?.id,
      unreadMention: false,
      comment: { id: latest.id },
    });
    expect(read).not.toHaveProperty("mentionPreview");
  });

  test("a snoozed group is hidden until the snooze ends or new activity arrives", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "one");
    const [shown] = await inbox(workspace, ada.credentials);
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const snoozed = await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${shown?.id}`,
      { snoozedUntilAt: later },
    );
    expect(Notification.parse(snoozed.body).snoozedUntilAt).toBe(later);
    expect(await inbox(workspace, ada.credentials)).toEqual([]);
    expect(
      await inbox(workspace, ada.credentials, "includeSnoozed=true"),
    ).toHaveLength(1);
    await comment(workspace, bob.credentials, task.id, "two");
    expect(await inbox(workspace, ada.credentials)).toMatchObject([
      { readAt: null, snoozedUntilAt: null, comment: { excerpt: "two" } },
    ]);
  });

  test("a snooze time takes Z or a UTC offset, and a local time without an offset or a date without a time is rejected", () => {
    const accepts = (snoozedUntilAt: string) =>
      UpdateNotification.safeParse({ snoozedUntilAt }).success;
    expect(accepts("2026-12-09T00:00:00Z")).toBe(true);
    expect(accepts("2026-12-09T00:00:00.000Z")).toBe(true);
    expect(accepts("2026-12-09T09:00:00+09:00")).toBe(true);
    expect(accepts("2026-12-08T19:00:00-05:00")).toBe(true);
    expect(accepts("2026-12-09T09:00:00")).toBe(false);
    expect(accepts("2026-12-09")).toBe(false);
    expect(accepts("PT2H")).toBe(false);
  });

  test("a snooze time with a UTC offset is answered and stored as the same instant in UTC ending in Z", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "one");
    const [shown] = await inbox(workspace, ada.credentials);
    const instant = new Date(Math.ceil(Date.now() / 1000) * 1000 + 3_600_000);
    const snoozed = await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${shown?.id}`,
      { snoozedUntilAt: inTokyo(instant) },
    );
    expect(snoozed.status).toBe(200);
    expect(Notification.parse(snoozed.body).snoozedUntilAt).toBe(
      instant.toISOString(),
    );
    expect(await inbox(workspace, ada.credentials)).toEqual([]);
    expect(
      await inbox(workspace, ada.credentials, "includeSnoozed=true"),
    ).toMatchObject([{ snoozedUntilAt: instant.toISOString() }]);
  });

  test("a snooze time in year zero is a 400 that names the field", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "one");
    const [shown] = await inbox(workspace, ada.credentials);
    for (const snoozedUntilAt of [
      "0000-01-01T00:00:00Z",
      "0001-01-01T00:00:00+14:00",
    ]) {
      const sent = await act(
        workspace,
        ada.credentials,
        "PATCH",
        `/api/v1/notifications/${shown?.id}`,
        { snoozedUntilAt },
      );
      expect(refused(sent, "validation").errors).toMatchObject([
        { pointer: "/snoozedUntilAt" },
      ]);
    }
  });

  test("a snooze time with a UTC offset wakes at its instant, not at its local clock time read as UTC", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "one");
    const [shown] = await inbox(workspace, ada.credentials);
    const snoozed = await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${shown?.id}`,
      { snoozedUntilAt: inTokyo(new Date(Date.now() - 60_000)) },
    );
    expect(snoozed.status).toBe(200);
    expect(await inbox(workspace, ada.credentials)).toHaveLength(1);
  });

  test("a snooze whose time has passed shows the group again", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "one");
    const [shown] = await inbox(workspace, ada.credentials);
    const past = new Date(Date.now() - 1000).toISOString();
    await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${shown?.id}`,
      { snoozedUntilAt: past },
    );
    expect(await inbox(workspace, ada.credentials)).toHaveLength(1);
  });

  test("an archived group comes back unread with new activity", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "one");
    const [shown] = await inbox(workspace, ada.credentials);
    expect(
      (
        await act(
          workspace,
          ada.credentials,
          "POST",
          `/api/v1/notifications/${shown?.id}/archive`,
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await act(
          workspace,
          ada.credentials,
          "POST",
          `/api/v1/notifications/${shown?.id}/archive`,
        )
      ).status,
    ).toBe(204);
    expect(await inbox(workspace, ada.credentials)).toEqual([]);
    refused(
      await act(
        workspace,
        ada.credentials,
        "PATCH",
        `/api/v1/notifications/${shown?.id}`,
        { read: true },
      ),
      "not-found",
    );
    await comment(workspace, bob.credentials, task.id, "two");
    expect(await inbox(workspace, ada.credentials)).toMatchObject([
      { readAt: null, comment: { excerpt: "two" } },
    ]);
  });

  test("restoring an archived notification brings back what was archived with it, as read as it was, and leaves an earlier archive and newer activity alone", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    const move = async (id: string | undefined, to: "archive" | "restore") =>
      (
        await act(
          workspace,
          ada.credentials,
          "POST",
          `/api/v1/notifications/${id}/${to}`,
        )
      ).status;
    const archivedRows = async () =>
      (await rowsOf(workspace, ada.id)).map((row) => row.archived_at !== null);
    await comment(workspace, bob.credentials, task.id, "one");
    const [first] = await inbox(workspace, ada.credentials);
    expect(await move(first?.id, "archive")).toBe(204);
    await comment(workspace, bob.credentials, task.id, "two");
    const [second] = await inbox(workspace, ada.credentials);
    await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${second?.id}`,
      { read: true },
    );
    await comment(workspace, bob.credentials, task.id, "three");
    const [third] = await inbox(workspace, ada.credentials);
    expect(await move(third?.id, "archive")).toBe(204);
    await comment(workspace, bob.credentials, task.id, "four");
    expect(await archivedRows()).toEqual([true, true, true, false]);

    expect(await move(third?.id, "restore")).toBe(204);
    expect(await archivedRows()).toEqual([true, false, false, false]);
    expect(
      (await rowsOf(workspace, ada.id)).map((row) => row.read_at !== null),
    ).toEqual([false, true, false, false]);
    expect(await move(third?.id, "restore")).toBe(204);
    expect(await archivedRows()).toEqual([true, false, false, false]);
    refused(
      await act(
        workspace,
        bob.credentials,
        "POST",
        `/api/v1/notifications/${first?.id}/restore`,
      ),
      "not-found",
    );
  });

  test("a group whose notifications are snoozed until different times comes back from an archive with both times", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    const times = ["2099-01-01T09:00:00.000Z", "2099-01-02T09:00:00.000Z"];
    let id: string | undefined;
    for (const snoozedUntilAt of times.toReversed()) {
      await comment(workspace, bob.credentials, task.id, "Later");
      id = (await inbox(workspace, ada.credentials))[0]?.id;
      await workspace.pool.query(
        "UPDATE notification SET snoozed_until_at = $1 WHERE id = $2",
        [snoozedUntilAt, id],
      );
    }
    const path = `/api/v1/notifications/${id}`;
    await act(workspace, ada.credentials, "POST", `${path}/archive`);
    expect(
      await inbox(workspace, ada.credentials, "includeSnoozed=true"),
    ).toEqual([]);
    await act(workspace, ada.credentials, "POST", `${path}/restore`);
    expect(
      (await rowsOf(workspace, ada.id)).map((row) => [
        row.archived_at,
        row.snoozed_until_at?.toISOString(),
      ]),
    ).toEqual(times.toReversed().map((time) => [null, time]));
    expect(
      await inbox(workspace, ada.credentials, "includeSnoozed=true"),
    ).toMatchObject([{ id, snoozedUntilAt: times[0] }]);
  });

  test("a notification of a task the reader can no longer read is hidden and cannot be changed", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: bob.id,
    });
    const [shown] = await inbox(workspace, bob.credentials);
    await act(
      workspace,
      workspace.admin,
      "DELETE",
      `/api/v1/projects/ENG/members/${bob.id}`,
    );
    expect(await inbox(workspace, bob.credentials)).toEqual([]);
    refused(
      await act(
        workspace,
        bob.credentials,
        "PATCH",
        `/api/v1/notifications/${shown?.id}`,
        { read: true },
      ),
      "not-found",
    );
    refused(
      await act(
        workspace,
        bob.credentials,
        "POST",
        `/api/v1/notifications/${shown?.id}/archive`,
      ),
      "not-found",
    );
    expect(task.id).toBeDefined();
  });

  test("another person's notification is not found", async () => {
    const { workspace, ada, bob } = await team();
    await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: bob.id,
    });
    const [shown] = await inbox(workspace, bob.credentials);
    refused(
      await act(
        workspace,
        ada.credentials,
        "PATCH",
        `/api/v1/notifications/${shown?.id}`,
        { read: true },
      ),
      "not-found",
    );
    refused(
      await act(
        workspace,
        ada.credentials,
        "POST",
        "/api/v1/notifications/read-all",
        { upToId: shown?.id },
      ),
      "not-found",
    );
  });

  test("pruning deletes notifications archived longer ago than event retention, and keeps the rest", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "old");
    await comment(workspace, bob.credentials, task.id, "recent");
    await comment(workspace, bob.credentials, task.id, "open");
    await fanOut(database(workspace.pool));
    await workspace.pool.query(
      `UPDATE notification SET archived_at = now() - make_interval(days => CASE WHEN event_seq = (SELECT min(event_seq) FROM notification) THEN 400 ELSE 1 END)
       WHERE event_seq < (SELECT max(event_seq) FROM notification)`,
    );
    await pruneExpired(database(workspace.pool));
    expect(
      (await inbox(workspace, ada.credentials)).map(
        (each) => each.comment?.excerpt,
      ),
    ).toEqual(["open"]);
    expect(await rowsOf(workspace, ada.id)).toHaveLength(2);
  });

  test(`fan-out archives a person's oldest notifications past ${inboxCap}`, async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await workspace.pool.query(
      `INSERT INTO notification (user_id, event_seq, type, task_id, created_at)
       SELECT $1, -seq, 'taskNewComment', $2, now() FROM generate_series(1, ${inboxCap}) AS seq`,
      [ada.id, task.id],
    );
    await comment(workspace, bob.credentials, task.id, "one more");
    const { rows } = await workspace.pool.query<{ event_seq: string }>(
      "SELECT event_seq FROM notification WHERE user_id = $1 AND archived_at IS NOT NULL",
      [ada.id],
    );
    await fanOut(database(workspace.pool));
    const archived = await workspace.pool.query<{ event_seq: string }>(
      "SELECT event_seq FROM notification WHERE user_id = $1 AND archived_at IS NOT NULL",
      [ada.id],
    );
    expect(rows).toEqual([]);
    expect(archived.rows.map((row) => Number(row.event_seq))).toEqual([
      -inboxCap,
    ]);
  });

  test("fan-out past the Inbox cap keeps the time of an archive that ran at the same time", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await workspace.pool.query(
      `INSERT INTO notification (user_id, event_seq, type, task_id, created_at)
       SELECT $1, -seq, 'taskNewComment', $2, now() FROM generate_series(1, ${inboxCap}) AS seq`,
      [ada.id, task.id],
    );
    await comment(workspace, bob.credentials, task.id, "one more");
    const archivedAt = new Date("2026-01-01T09:00:00.000Z");
    const holder = await heldTransaction(workspace);
    await holder.query(
      "UPDATE notification SET archived_at = $1 WHERE event_seq = $2",
      [archivedAt, -inboxCap],
    );
    const fanningOut = fanOut(database(workspace.pool));
    settledBeforeTeardown(fanningOut);
    await untilWaitingOnALock(workspace, {
      waiters: [fanningOut],
      blockedBy: holder.pid,
    });
    await holder.end("COMMIT");
    await fanningOut;
    const { rows } = await workspace.pool.query(
      "SELECT archived_at FROM notification WHERE archived_at IS NOT NULL",
    );
    expect(rows).toEqual([{ archived_at: archivedAt }]);
  });
});

const setResolved = (
  workspace: Workspace,
  as: Credentials,
  { id }: { id: string },
  resolved: boolean,
) =>
  act(
    workspace,
    as,
    "POST",
    `/api/v1/comments/${id}/${resolved ? "resolve" : "reopen"}`,
  );

describe("a person's answer reads their mentions (formal/mention-answers.tla.ts)", () => {
  type Said = { id: string };

  async function discussion() {
    const setup = await team();
    const { workspace, ada, bob } = setup;
    const { id: ref } = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    const say =
      (as: Credentials) =>
      async (body: string, parent?: Said): Promise<Said> => {
        const path = `/api/v1/tasks/${ref}/comments`;
        const parentId = parent?.id ?? null;
        const sent = await act(workspace, as, "POST", path, { body, parentId });
        expect(sent.status, JSON.stringify(sent.body)).toBe(201);
        return sent.body as Said;
      };
    const unread = async () => {
      const { rows } = await workspace.pool.query<{ body: string }>(
        `SELECT body FROM notification JOIN comment ON comment.id = comment_id
         WHERE user_id = $1 AND read_at IS NULL ORDER BY event_seq`,
        [ada.id],
      );
      return rows.map(({ body }) => body);
    };
    return {
      ...setup,
      unread,
      deliver: () => fanOut(database(workspace.pool)),
      shown: async () => (await inbox(workspace, ada.credentials))[0],
      byAda: say(ada.credentials),
      byBob: say(bob.credentials),
      say,
    };
  }

  test("a reply reads the mentions of its thread at once, and leaves another thread and other notifications unread", async () => {
    const { byAda, byBob, deliver, unread, shown } = await discussion();
    const first = await byBob("Which venue?");
    const nested = await byBob("@ada Osaka?", first);
    const second = await byBob("@ada which date?");
    await deliver();
    await byAda("Osaka is fine.", first);
    const left = ["Which venue?", "@ada which date?"];
    expect(await unread()).toEqual(left);
    await deliver();
    expect(await unread()).toEqual(left);
    expect(await shown()).toMatchObject({
      unreadMention: true,
      unreadMentionCommentId: second.id,
    });
    await byBob("@ada and lunch?", nested);
    await deliver();
    await byAda("Yes.", nested);
    expect(await unread()).toEqual(left);
  });

  test("a comment outside a thread reads every earlier mention, and what comes later stays unread", async () => {
    const { byAda, byBob, deliver, unread, shown } = await discussion();
    await byBob("@ada which venue?");
    await byBob("@ada which date?");
    await byBob("No hurry.");
    await deliver();
    await byAda("Osaka, in May.");
    expect(await unread()).toEqual(["No hurry."]);
    await byBob("Thanks.");
    expect(await shown()).toMatchObject({
      readAt: null,
      unreadMention: false,
      unreadMentionCommentId: null,
    });
    await byBob("@ada who comes?");
    await deliver();
    expect(await unread()).toEqual(["No hurry.", "Thanks.", "@ada who comes?"]);
  });

  test("a mention in the description is read by a comment outside a thread, not by a reply in one", async () => {
    const { workspace, ada, bob } = await team();
    const { id } = await newTask(workspace, bob.credentials, {
      projectId: engId(workspace),
      title: "Export",
      description: "@ada which format?",
    });
    const note = await comment(workspace, bob.credentials, id, "For May.");
    const readAt = async () => (await rowsOf(workspace, ada.id))[0]?.read_at;
    expect(await readAt()).toBeNull();
    const path = `/api/v1/tasks/${id}/comments`;
    await act(workspace, ada.credentials, "POST", path, {
      body: "Noted.",
      parentId: note.id,
    });
    expect(await readAt()).toBeNull();
    await comment(workspace, ada.credentials, id, "CSV.");
    expect(await readAt()).toEqual(expect.any(Date));
  });

  test("an answer that is written before the mention reaches the inbox reads it there, and not a later mention", async () => {
    const { byAda, byBob, deliver, unread } = await discussion();
    const question = await byBob("@ada which venue?");
    await byAda("Osaka.", question);
    await byBob("@ada which hall?", question);
    await deliver();
    expect(await unread()).toEqual(["@ada which hall?"]);
  });

  test("a comment outside a thread reads an earlier mention also when a reply to it arrives in the same delivery", async () => {
    const { byAda, byBob, deliver, unread } = await discussion();
    await byBob("@ada which venue?");
    const answer = await byAda("Osaka.");
    await byAda("In May.", answer);
    await byBob("@ada which hall?", answer);
    await deliver();
    expect(await unread()).toEqual(["@ada which hall?"]);
  });

  test("an answer by someone else or by a mentioned agent leaves the person's mention unread", async () => {
    const { workspace, cal, say, byBob, deliver, unread } = await discussion();
    const bot = await agentMember(workspace);
    const question = await byBob("@ada @bot @cal which venue?");
    await deliver();
    await say(bot.credentials)("Osaka has room.", question);
    await say(cal.credentials)("Osaka.");
    await deliver();
    expect((await unread())[0]).toBe("@ada @bot @cal which venue?");
    const [ofCal] = await rowsOf(workspace, cal.id);
    expect(ofCal).toMatchObject({
      type: "taskCommentMention",
      read_at: expect.any(Date),
    });
  });

  test("resolving a thread reads the mentions in it for whoever resolves, at once, and for nobody else", async () => {
    const { workspace, ada, cal, byBob, deliver, unread } = await discussion();
    const thread = await byBob("Two questions.");
    await byBob("@ada @cal which venue?", thread);
    await byBob("@ada which date?");
    await deliver();
    await setResolved(workspace, ada.credentials, thread, true);
    const left = ["Two questions.", "@ada which date?"];
    expect(await unread()).toEqual(left);
    expect((await rowsOf(workspace, cal.id))[0]?.read_at).toBeNull();
    await setResolved(workspace, ada.credentials, thread, false);
    await deliver();
    expect(await unread()).toEqual(left);
    await byBob("@ada and lunch?", thread);
    await deliver();
    await setResolved(workspace, cal.credentials, thread, true);
    await deliver();
    expect(await unread()).toEqual([...left, "@ada and lunch?"]);
    expect((await rowsOf(workspace, cal.id))[0]?.read_at).not.toBeNull();
  });

  test("resolving before the mention reaches the inbox reads it there, and not a later mention", async () => {
    const { workspace, ada, byBob, deliver, unread } = await discussion();
    const question = await byBob("@ada which venue?");
    await setResolved(workspace, ada.credentials, question, true);
    await byBob("@ada which hall?", question);
    await deliver();
    expect(await unread()).toEqual(["@ada which hall?"]);
  });

  test("opening a thread again, or an agent that resolves it, reads nobody's mention", async () => {
    const { workspace, ada, bob, cal, byBob, say, deliver, unread } =
      await discussion();
    const bot = await agentMember(workspace);
    const question = await byBob("@ada @bot which venue?");
    await say(cal.credentials)("@bob is there parking?");
    await setResolved(workspace, cal.credentials, question, true);
    await deliver();
    await setResolved(workspace, ada.credentials, question, false);
    await setResolved(workspace, bot.credentials, question, true);
    await deliver();
    expect(await unread()).toEqual([
      "@ada @bot which venue?",
      "@bob is there parking?",
    ]);
    const forBob = await rowsOf(workspace, bob.id);
    expect(forBob.map(({ read_at }) => read_at)).toEqual([null]);
  });

  test("the inbox names the oldest unread mention whose comment still exists", async () => {
    const { workspace, ada, bob, byBob, shown } = await discussion();
    const first = await byBob("@ada which venue?");
    const second = await byBob("@ada which date?");
    await byBob("No hurry.");
    const named = async () => (await shown())?.unreadMentionCommentId;
    const remove = ({ id }: Said) =>
      act(workspace, bob.credentials, "DELETE", `/api/v1/comments/${id}`);
    expect(await named()).toBe(first.id);
    await remove(first);
    expect(await named()).toBe(second.id);
    await remove(second);
    expect(await named()).toBeNull();
    await byBob("@ada who comes?");
    const newest = await shown();
    expect(newest?.unreadMentionCommentId).toBe(newest?.comment?.id);
    await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${newest?.id}`,
      { read: true },
    );
    expect(await named()).toBeNull();
  });
});

describe("group actions name a notification (formal/Inbox.tla)", () => {
  async function loadedThenNewer() {
    const setup = await team();
    const { workspace, ada, bob } = setup;
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "loaded");
    const [loaded] = await inbox(workspace, ada.credentials);
    await comment(workspace, bob.credentials, task.id, "arrived later");
    await fanOut(database(workspace.pool));
    return { ...setup, loaded: loaded as Notification };
  }

  const groupActions: [
    string,
    (team: Team & { loaded: Notification }) => Promise<unknown>,
  ][] = [
    [
      "mark read",
      ({ workspace, ada, loaded }) =>
        act(
          workspace,
          ada.credentials,
          "PATCH",
          `/api/v1/notifications/${loaded.id}`,
          { read: true },
        ),
    ],
    [
      "snooze",
      ({ workspace, ada, loaded }) =>
        act(
          workspace,
          ada.credentials,
          "PATCH",
          `/api/v1/notifications/${loaded.id}`,
          { snoozedUntilAt: new Date(Date.now() + 3_600_000).toISOString() },
        ),
    ],
    [
      "archive",
      ({ workspace, ada, loaded }) =>
        act(
          workspace,
          ada.credentials,
          "POST",
          `/api/v1/notifications/${loaded.id}/archive`,
        ),
    ],
    [
      "mark all read",
      ({ workspace, ada, loaded }) =>
        act(
          workspace,
          ada.credentials,
          "POST",
          "/api/v1/notifications/read-all",
          { upToId: loaded.id },
        ),
    ],
  ];

  test.each(groupActions)(
    "%s named by an older notification leaves a newer one unread, unsnoozed, and unarchived",
    async (_, action) => {
      const setup = await loadedThenNewer();
      await action(setup);
      const rows = await rowsOf(setup.workspace, setup.ada.id);
      expect(rows.at(-1)).toMatchObject({
        read_at: null,
        snoozed_until_at: null,
        archived_at: null,
      });
      expect(await inbox(setup.workspace, setup.ada.credentials)).toMatchObject(
        [{ readAt: null, comment: { excerpt: "arrived later" } }],
      );
    },
  );

  test("archiving read groups up to a notification leaves a group with newer unread activity in the inbox", async () => {
    const setup = await loadedThenNewer();
    const { workspace, ada, loaded } = setup;
    await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${loaded.id}`,
      { read: true },
    );
    const sent = await act(
      workspace,
      ada.credentials,
      "POST",
      "/api/v1/notifications/archive-read?returnId=true",
      { upToId: loaded.id },
    );
    expect(sent.status).toBe(200);
    expect(sent.body).toBe(loaded.id);
    expect(
      (await rowsOf(workspace, ada.id)).map((row) => row.archived_at !== null),
    ).toEqual([true, false]);
    expect(await inbox(workspace, ada.credentials)).toMatchObject([
      { readAt: null, comment: { excerpt: "arrived later" } },
    ]);
  });

  test("archiving read groups returns an archived ID when the cutoff notification stays unread", async () => {
    const { workspace, ada, bob } = await team();
    for (const title of ["Review the quote", "Confirm the booking"]) {
      const task = await newTask(workspace, ada.credentials, {
        projectId: engId(workspace),
        title,
      });
      await comment(workspace, bob.credentials, task.id, title);
    }
    const [cutoff, earlier] = await inbox(workspace, ada.credentials);
    if (!cutoff || !earlier) throw new Error("Expected two notifications");
    await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${earlier.id}`,
      { read: true },
    );
    const sent = await act(
      workspace,
      ada.credentials,
      "POST",
      "/api/v1/notifications/archive-read?returnId=true",
      { upToId: cutoff.id },
    );
    expect(sent.status).toBe(200);
    expect(sent.body).toBe(earlier.id);
    expect(await inbox(workspace, ada.credentials)).toMatchObject([
      { id: cutoff.id, readAt: null },
    ]);
  });

  async function snoozedThenNewer() {
    const setup = await team();
    const { workspace, ada, bob } = setup;
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "snoozed");
    const [older] = await inbox(workspace, ada.credentials);
    await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${older?.id}`,
      { snoozedUntilAt: new Date(Date.now() + 3_600_000).toISOString() },
    );
    await comment(workspace, bob.credentials, task.id, "awake");
    const [newer] = await inbox(workspace, ada.credentials);
    return { ...setup, newer: newer as Notification };
  }

  test("marking all read marks every notification of a shown group, so the group stays read when an older snooze ends", async () => {
    const { workspace, ada, newer } = await snoozedThenNewer();
    await act(
      workspace,
      ada.credentials,
      "POST",
      "/api/v1/notifications/read-all",
      {
        upToId: newer.id,
      },
    );
    expect(
      (await rowsOf(workspace, ada.id)).every((row) => row.read_at !== null),
    ).toBe(true);
  });

  test("archiving read groups archives a shown read group that also holds an older snoozed notification", async () => {
    const { workspace, ada, newer } = await snoozedThenNewer();
    await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${newer.id}`,
      {
        read: true,
      },
    );
    await act(
      workspace,
      ada.credentials,
      "POST",
      "/api/v1/notifications/archive-read",
      {
        upToId: newer.id,
      },
    );
    expect(
      await inbox(workspace, ada.credentials, "includeSnoozed=true"),
    ).toEqual([]);
  });

  test("marking all read and archiving read groups leave a snoozed group alone", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
    });
    await comment(workspace, bob.credentials, task.id, "one");
    const [shown] = await inbox(workspace, ada.credentials);
    await act(
      workspace,
      ada.credentials,
      "PATCH",
      `/api/v1/notifications/${shown?.id}`,
      {
        snoozedUntilAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    );
    for (const action of ["read-all", "archive-read"]) {
      await act(
        workspace,
        ada.credentials,
        "POST",
        `/api/v1/notifications/${action}`,
        {
          upToId: shown?.id,
        },
      );
    }
    expect(await rowsOf(workspace, ada.id)).toMatchObject([
      { read_at: null, archived_at: null },
    ]);
  });

  test("archiving read groups skips a group with an unread notification up to that point", async () => {
    const { workspace, ada, loaded } = await loadedThenNewer();
    const [newest] = await inbox(workspace, ada.credentials);
    await act(
      workspace,
      ada.credentials,
      "POST",
      "/api/v1/notifications/archive-read",
      { upToId: newest?.id },
    );
    expect(
      (await rowsOf(workspace, ada.id)).every(
        (row) => row.archived_at === null,
      ),
    ).toBe(true);
    expect(loaded.id).not.toBe(newest?.id);
  });

  test.each([
    {
      name: "without a body or content type",
      restored: [false, false, true],
    },
    {
      name: "without a body and with a JSON content type",
      headers: { "content-type": "application/json" },
      restored: [false, false, true],
    },
    {
      name: "with an empty JSON body",
      headers: { "content-type": "application/json" },
      rawBody: "",
      restored: [false, false, true],
    },
    {
      name: "with archivedTogether in the query",
      query: "?archivedTogether=true",
      restored: [true, true, true],
    },
  ])(
    "restoring $name keeps each notification's read and snooze state",
    async ({ query = "", headers, rawBody, restored }) => {
      const { workspace, ada, bob } = await team();
      const create = (title: string) =>
        newTask(workspace, ada.credentials, {
          projectId: engId(workspace),
          title,
        });
      const first = await create("First task");
      const second = await create("Second task");
      await comment(workspace, bob.credentials, first.id, "Earlier comment");
      const [snoozed] = await inbox(workspace, ada.credentials);
      const snoozedUntilAt = "2099-01-01T09:00:00.000Z";
      await act(
        workspace,
        ada.credentials,
        "PATCH",
        `/api/v1/notifications/${snoozed?.id}`,
        { snoozedUntilAt },
      );
      await comment(workspace, bob.credentials, first.id, "First comment");
      await comment(workspace, bob.credentials, second.id, "Second comment");
      const [newest, older] = await inbox(workspace, ada.credentials);
      await workspace.pool.query(
        "UPDATE notification SET read_at = now() WHERE id = ANY($1::uuid[])",
        [[newest?.id, older?.id]],
      );
      const before = await rowsOf(workspace, ada.id);
      await act(
        workspace,
        ada.credentials,
        "POST",
        "/api/v1/notifications/archive-read",
        { upToId: newest?.id },
      );
      expect(
        await inbox(workspace, ada.credentials, "includeSnoozed=true"),
      ).toEqual([]);

      const path = `/api/v1/notifications/${newest?.id}/restore${query}`;
      const sent = await send(workspace.app, "POST", path, {
        as: ada.credentials,
        ...(headers && { headers }),
        rawBody,
      });
      expect(sent.status, sent.text).toBe(204);
      const after = await rowsOf(workspace, ada.id);
      expect(after.map(({ archived_at }) => archived_at === null)).toEqual(
        restored,
      );
      expect(
        after.map(({ read_at, snoozed_until_at }) => [
          read_at,
          snoozed_until_at,
        ]),
      ).toEqual(
        before.map(({ read_at, snoozed_until_at }) => [
          read_at,
          snoozed_until_at,
        ]),
      );
    },
  );
});

test.each([
  ["unread", sql`read_at = null`],
  ["snoozed", sql`snoozed_until_at = now() + interval '1 day'`],
] as const)(
  "archive read keeps a group that becomes %s while waiting for its lock",
  async (_, change) => {
    const { workspace, ada, bob } = await team();
    const notifyOn = async (title: string) => {
      const task = await newTask(workspace, ada.credentials, {
        projectId: engId(workspace),
        title,
      });
      await comment(workspace, bob.credentials, task.id, title);
      return task;
    };
    const changingTask = await notifyOn("Changing");
    const readTask = await notifyOn("Stays read");
    const [staysRead, changing] = await inbox(workspace, ada.credentials);
    if (!staysRead || !changing) throw new Error("Expected two inbox groups");
    await workspace.pool.query(
      "UPDATE notification SET read_at = now() WHERE user_id = $1",
      [ada.id],
    );

    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`UPDATE notification SET ${change} WHERE id = ${changing.id}`,
        ),
      request: () =>
        send(
          workspace.app,
          "POST",
          "/api/v1/notifications/archive-read?returnId=true",
          {
            as: ada.credentials,
            body: { upToId: staysRead.id },
          },
        ),
    });
    expect(sent.status, sent.text).toBe(200);
    const rows = await rowsOf(workspace, ada.id);
    expect(
      rows.find((row) => row.task_id === changingTask.id)?.archived_at,
    ).toBeNull();
    expect(
      rows.find((row) => row.task_id === readTask.id)?.archived_at,
    ).toBeInstanceOf(Date);
    expect(sent.body).toBe(staysRead.id);
  },
);

describe.each([
  ["read-all", "read_at"],
  ["archive-read", "archived_at"],
] as const)("%s for one tab", (action, column) => {
  async function twoGroups() {
    const setup = await team();
    const { workspace, ada, bob } = setup;
    const create = (title: string) =>
      newTask(workspace, ada.credentials, {
        projectId: engId(workspace),
        title,
      });
    const mentioned = await create("Mentioned");
    const followed = await create("Followed");
    const say = (task: Task, body: string) =>
      comment(workspace, bob.credentials, task.id, body);
    const load = async () => {
      const shown = await inbox(workspace, ada.credentials);
      if (action === "archive-read") {
        await workspace.pool.query(
          "UPDATE notification SET read_at = now() WHERE user_id = $1",
          [ada.id],
        );
      }
      return shown;
    };
    const apply = async (body: {
      upToId: string | undefined;
      inboxTab?: string;
    }) => {
      await fanOut(database(workspace.pool));
      const sent = await act(
        workspace,
        ada.credentials,
        "POST",
        `/api/v1/notifications/${action}`,
        body,
      );
      expect(sent.status, JSON.stringify(sent.body)).toBe(204);
      return (await rowsOf(workspace, ada.id)).map(
        (row) => row[column] !== null,
      );
    };
    return { ...setup, mentioned, followed, say, load, apply };
  }

  test("changes only the groups of that tab", async () => {
    const { mentioned, followed, say, load, apply } = await twoGroups();
    await say(mentioned, "one");
    await say(followed, "two");
    await say(mentioned, "@ada three");
    const [priority, other] = await load();
    expect(await apply({ upToId: other?.id, inboxTab: "other" })).toEqual([
      false,
      true,
      false,
    ]);
    expect(await apply({ upToId: priority?.id, inboxTab: "priority" })).toEqual(
      [true, true, true],
    );
  });

  test("changes the groups of both tabs without inboxTab", async () => {
    const { mentioned, followed, say, load, apply } = await twoGroups();
    await say(followed, "one");
    await say(mentioned, "@ada two");
    const [newest] = await load();
    expect(await apply({ upToId: newest?.id })).toEqual([true, true]);
  });

  test("leaves a group alone that gets a mention after the list was loaded", async () => {
    const { mentioned, followed, say, load, apply } = await twoGroups();
    await say(followed, "one");
    await say(mentioned, "@ada two");
    const [priority, other] = await load();
    await say(followed, "@ada three");
    expect(await apply({ upToId: other?.id, inboxTab: "other" })).toEqual([
      false,
      false,
      false,
    ]);
    expect(await apply({ upToId: priority?.id, inboxTab: "priority" })).toEqual(
      [false, true, false],
    );
  });

  test("treats a group as Other once its mention is archived and a comment follows", async () => {
    const { workspace, ada, mentioned, say, load, apply } = await twoGroups();
    await say(mentioned, "@ada one");
    const [mention] = await load();
    await act(
      workspace,
      ada.credentials,
      "POST",
      `/api/v1/notifications/${mention?.id}/archive`,
    );
    await say(mentioned, "two");
    const [followUp] = await load();
    const upToId = followUp?.id;
    expect((await apply({ upToId, inboxTab: "priority" })).at(-1)).toBe(false);
    expect((await apply({ upToId, inboxTab: "other" })).at(-1)).toBe(true);
  });
});

describe("who may use the notification routes", () => {
  test("an agent gets humans-only on every inbox and settings route", async () => {
    const { workspace } = await team();
    const bot = await agentMember(workspace);
    const id = "00000000-0000-7000-8000-000000000000";
    const calls: [string, string, unknown?][] = [
      ["GET", "/api/v1/notifications"],
      ["PATCH", `/api/v1/notifications/${id}`, { read: true }],
      ["POST", `/api/v1/notifications/${id}/archive`],
      ["POST", `/api/v1/notifications/${id}/restore`],
      ["POST", "/api/v1/notifications/read-all", { upToId: id }],
      ["POST", "/api/v1/notifications/archive-read", { upToId: id }],
      ["GET", "/api/v1/me/notification-settings"],
      ["PATCH", "/api/v1/me/notification-settings", {}],
    ];
    for (const [method, path, body] of calls) {
      refused(
        await act(workspace, bot.credentials, method, path, body),
        "humans-only",
      );
    }
  });

  test("a token with only the read scope reads the inbox and settings, and changes nothing", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Export",
      assigneeId: bob.id,
    });
    const reader = await personalToken(workspace, bob.credentials, ["read"]);
    const [shown] = await inbox(workspace, reader);
    expect(
      (await act(workspace, reader, "GET", "/api/v1/me/notification-settings"))
        .status,
    ).toBe(200);
    expect(
      (
        await act(
          workspace,
          reader,
          "GET",
          `/api/v1/tasks/${task.id}/subscribers`,
        )
      ).status,
    ).toBe(200);
    const writes: [string, string, unknown?][] = [
      ["PATCH", `/api/v1/notifications/${shown?.id}`, { read: true }],
      ["POST", `/api/v1/notifications/${shown?.id}/archive`],
      ["POST", `/api/v1/notifications/${shown?.id}/restore`],
      ["POST", "/api/v1/notifications/read-all", { upToId: shown?.id }],
      ["POST", "/api/v1/notifications/archive-read", { upToId: shown?.id }],
      ["PATCH", "/api/v1/me/notification-settings", {}],
      ["PUT", `/api/v1/tasks/${task.id}/subscribers/me`],
      ["DELETE", `/api/v1/tasks/${task.id}/subscribers/me`],
    ];
    for (const [method, path, body] of writes) {
      refused(await act(workspace, reader, method, path, body), "forbidden");
    }
  });
});

test("the inbox leaves out a task that moved to a private team after it was found", async () => {
  const { workspace, project, ada, bob } = await team();
  const { admin } = workspace;
  const target = await createProject(workspace, admin, "PRIVATE");
  const outcome = result(
    await outcomes(workspace, admin).create({
      name: "Private delivery",
      leadTeamId: target.id,
    }),
    201,
  );
  const task = await newTask(workspace, ada.credentials, {
    projectId: project.id,
    title: "Assigned work",
    assigneeId: bob.id,
  });
  await fanOut(database(workspace.pool));
  const gate = holdTaskSummary(workspace);
  const read = send(workspace.app, "GET", "/api/v1/notifications", {
    as: bob.credentials,
  });
  settledBeforeTeardown(read);
  await gate.queried;
  written(
    await patchTask(workspace, admin, task.id, {
      projectId: target.id,
      outcomeId: outcome.id,
    }),
  );
  gate.resume();
  const response = await read;
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ data: [], nextCursor: null });
}, 30000);

test("the inbox keeps its next page when a task of a full page moved to a private team", async () => {
  const { workspace, project, ada, bob } = await team();
  const { admin } = workspace;
  const target = await createProject(workspace, admin, "PRIVATE");
  let newest = "";
  for (const title of ["First", "Second", "Third", "Newest"]) {
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title,
      assigneeId: bob.id,
    });
    newest = task.id;
  }
  await fanOut(database(workspace.pool));
  const listed = (cursor = "") =>
    send(workspace.app, "GET", `/api/v1/notifications?limit=2${cursor}`, {
      as: bob.credentials,
    });
  const gate = holdTaskSummary(workspace);
  const read = listed();
  settledBeforeTeardown(read);
  await gate.queried;
  written(await patchTask(workspace, admin, newest, { projectId: target.id }));
  gate.resume();
  const first = NotificationPage.parse((await read).body);
  expect(first.data.map((each) => each.task.title)).toEqual(["Third"]);
  expect(first.nextCursor).not.toBeNull();
  const second = NotificationPage.parse(
    (await listed(`&cursor=${first.nextCursor}`)).body,
  );
  expect(second.data.map((each) => each.task.title)).toEqual([
    "Second",
    "First",
  ]);
  expect(second.nextCursor).toBeNull();
}, 30000);

describe("handoff notes, status changes, and reading a task's notifications", () => {
  test.each(["before", "after"] as const)(
    "Undo clears a Give back delivered %s it, and a later Give back is unread",
    async (delivery) => {
      const { workspace, project, bob, cal } = await team();
      const db = database(workspace.pool);
      const task = await newTask(workspace, bob.credentials, {
        projectId: engId(workspace),
        statusId: project.statuses.started,
        title: "Review export",
        assigneeId: bob.id,
      });
      await update(workspace, bob.credentials, task.id, { delegateId: cal.id });
      await fanOut(db);
      const giveBack = (note: string) =>
        update(workspace, cal.credentials, task.id, {
          delegateId: null,
          handoffNote: note,
        });
      const undo = async ({ version }: Task) =>
        written(
          await patchTask(
            workspace,
            cal.credentials,
            task.id,
            { delegateId: cal.id },
            { "If-Match": `"${version}"` },
          ),
        ).task;
      const returned = await giveBack("First review");
      const returnEvent = (await eventsOf(workspace, task.id)).find(
        (each) => each.type === "task.delegated" && each.actor.id === cal.id,
      );
      if (!returnEvent) throw new Error("The Give back event was not saved");
      let oldId: string | undefined;
      if (delivery === "before") {
        const [notice] = await inbox(
          workspace,
          bob.credentials,
          "unreadOnly=true",
        );
        expect(notice).toMatchObject({
          type: "taskReturnedToYou",
          comment: { text: "First review" },
          readAt: null,
          waitingForYou: true,
        });
        oldId = notice?.id;
      }
      expect((await undo(returned)).holderId).toBe(cal.id);
      if (delivery === "after") {
        await db.transaction(async (tx) => {
          await fanOutEventsAfter(tx, returnEvent.seq - 1, 1);
        });
      }
      expect(
        await readInbox(workspace, bob.credentials, "unreadOnly=true"),
      ).toEqual([]);
      const [cleared] = await readInbox(workspace, bob.credentials);
      expect(cleared).toMatchObject({
        type: "taskReturnedToYou",
        readAt: expect.any(String),
        waitingForYou: false,
      });
      if (oldId) expect(cleared?.id).toBe(oldId);

      await giveBack("Second review");
      const [fresh] = await inbox(
        workspace,
        bob.credentials,
        "unreadOnly=true",
      );
      expect(fresh).toMatchObject({
        type: "taskReturnedToYou",
        comment: { text: "Second review" },
        readAt: null,
        waitingForYou: true,
      });
      expect(fresh?.id).not.toBe(cleared?.id);
      await update(workspace, bob.credentials, task.id, { delegateId: cal.id });
      expect(
        await inbox(workspace, bob.credentials, "unreadOnly=true"),
      ).toMatchObject([{ id: fresh?.id, readAt: null, waitingForYou: false }]);

      if (delivery === "before") {
        const third = await giveBack("Third review");
        const [notice] = await inbox(workspace, bob.credentials);
        const path = `/api/v1/notifications/${notice?.id}`;
        const snoozedUntilAt = "2099-01-01T00:00:00.000Z";
        const changed = await act(workspace, bob.credentials, "PATCH", path, {
          read: true,
          snoozedUntilAt,
        });
        expect(changed.status).toBe(200);
        const { readAt } = Notification.parse(changed.body);
        expect(readAt).not.toBeNull();
        await undo(third);
        expect(await readInbox(workspace, bob.credentials)).toEqual([]);
        expect(
          await readInbox(workspace, bob.credentials, "includeSnoozed=true"),
        ).toMatchObject([{ id: notice?.id, readAt, snoozedUntilAt }]);

        const fourth = await giveBack("Fourth review");
        const [latest] = await inbox(workspace, bob.credentials);
        const archived = await act(
          workspace,
          bob.credentials,
          "POST",
          `/api/v1/notifications/${latest?.id}/archive`,
        );
        expect(archived.status).toBe(204);
        const beforeUndo = await rowsOf(workspace, bob.id);
        await undo(fourth);
        expect(await rowsOf(workspace, bob.id)).toEqual(beforeUndo);
        expect(
          await readInbox(workspace, bob.credentials, "includeSnoozed=true"),
        ).toEqual([]);
      }
    },
  );

  test.each(["unassigned", "assigned to the giver"] as const)(
    "Undo also clears a Give back to the former delegate when the task was %s",
    async (assignment) => {
      const { workspace, project, bob, cal } = await team();
      const assigneeId = assignment === "unassigned" ? null : cal.id;
      const task = await newTask(workspace, cal.credentials, {
        projectId: project.id,
        statusId: project.statuses.started,
        title: "Review export",
        assigneeId,
      });
      const delegateId = assigneeId === null ? cal.id : null;
      if (delegateId) {
        await update(workspace, bob.credentials, task.id, { delegateId });
      } else {
        await update(workspace, cal.credentials, task.id, {
          delegateId: bob.id,
        });
        const [delegation] = await inbox(workspace, bob.credentials);
        const read = await act(
          workspace,
          bob.credentials,
          "PATCH",
          `/api/v1/notifications/${delegation?.id}`,
          { read: true },
        );
        expect(read.status).toBe(200);
        await update(workspace, bob.credentials, task.id, { delegateId });
      }
      const returned = await update(workspace, cal.credentials, task.id, {
        assigneeId: cal.id,
        delegateId: bob.id,
        handoffNote: "Please review again",
      });
      const [notice] = await inbox(
        workspace,
        bob.credentials,
        "unreadOnly=true",
      );
      expect(notice).toMatchObject({
        type: "taskDelegatedToYou",
        readAt: null,
      });
      expect(
        written(
          await patchTask(
            workspace,
            cal.credentials,
            task.id,
            { assigneeId, delegateId },
            { "If-Match": `"${returned.version}"` },
          ),
        ).task.holderId,
      ).toBe(cal.id);
      expect(
        await readInbox(workspace, bob.credentials, "unreadOnly=true"),
      ).toEqual([]);
    },
  );

  test("a hand-back or delegation carries its handoff note on one line, and leaves comment null without one", async () => {
    const { workspace, ada, bob, cal } = await team();
    const withNote = await newTask(workspace, bob.credentials, {
      projectId: engId(workspace),
      title: "With note",
      assigneeId: bob.id,
    });
    const withoutNote = await newTask(workspace, bob.credentials, {
      projectId: engId(workspace),
      title: "Without note",
      assigneeId: bob.id,
    });
    await update(workspace, bob.credentials, withNote.id, {
      delegateId: cal.id,
      handoffNote: "**Please** check the first batch\n\n- step one",
    });
    await update(workspace, bob.credentials, withoutNote.id, {
      delegateId: cal.id,
    });
    const calInbox = await inbox(workspace, cal.credentials);
    expect(
      calInbox.find((item) => item.task.id === withNote.id)?.comment,
    ).toMatchObject({
      excerpt: "**Please** check the first batch\n\n- step one",
      text: "Please check the first batch step one",
    });
    expect(
      calInbox.find((item) => item.task.id === withoutNote.id)?.comment,
    ).toBeNull();

    await update(workspace, cal.credentials, withNote.id, {
      delegateId: null,
      handoffNote: "Error or wait?",
    });
    await update(workspace, cal.credentials, withoutNote.id, {
      delegateId: null,
    });
    const bobInbox = await inbox(workspace, bob.credentials);
    expect(
      bobInbox.find((item) => item.task.id === withNote.id)?.comment,
    ).toMatchObject({
      excerpt: "Error or wait?",
      text: "Error or wait?",
    });
    expect(
      bobInbox.find((item) => item.task.id === withoutNote.id)?.comment,
    ).toBeNull();
    expect(await typesOf(workspace, ada.id)).toEqual([]);
  });

  test("a hand-off stored before its note was named in the notifications of the event still makes an Inbox row, with the note while the event is kept", async () => {
    const { workspace, bob, cal } = await team();
    const task = await newTask(workspace, bob.credentials, {
      projectId: engId(workspace),
      title: "Stored earlier",
      assigneeId: bob.id,
    });
    await update(workspace, bob.credentials, task.id, {
      delegateId: cal.id,
      handoffNote: "Over to you",
    });
    const { rowCount } = await workspace.pool.query(
      `UPDATE event SET notifications = jsonb_build_array((notifications -> 0) - 'commentId')
       WHERE type = 'task.delegated' AND notifications -> 0 ? 'commentId'`,
    );
    expect(rowCount).toBe(1);
    expect(await inbox(workspace, cal.credentials)).toMatchObject([
      { type: "taskDelegatedToYou", comment: { text: "Over to you" } },
    ]);
    await workspace.pool.query("DELETE FROM event");
    expect(await inbox(workspace, cal.credentials)).toMatchObject([
      { type: "taskDelegatedToYou", comment: null },
    ]);
  });

  test("a mention by the agent holding the task stays unread until the agent no longer holds it", async () => {
    const { workspace, ada, bob } = await team();
    const bot = await agentMember(workspace);
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Held by agent",
      assigneeId: bob.id,
      delegateId: bot.id,
    });
    await comment(workspace, bot.credentials, task.id, "@bob Euro or dollar?");
    const [before] = await inbox(workspace, bob.credentials);
    expect(before?.type).toBe("taskCommentMention");
    expect(before?.readAt).toBeNull();

    const timelineOf = async (ref: string, as: Credentials) => {
      const response = await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${ref}/timeline`,
        { as },
      );
      expect(response.status).toBe(200);
      return (response.body as { lastSeq: number }).lastSeq;
    };
    const whileHeld = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${task.identifier}/notifications/read`,
      {
        as: bob.credentials,
        body: {
          upToEventSeq: await timelineOf(task.identifier, bob.credentials),
        },
      },
    );
    expect(whileHeld.status).toBe(204);
    const [stillUnread] = await inbox(workspace, bob.credentials);
    expect(stillUnread?.readAt).toBeNull();

    await update(workspace, bot.credentials, task.id, { delegateId: null });
    await fanOut(database(workspace.pool));
    const afterHandBack = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${task.identifier}/notifications/read`,
      {
        as: bob.credentials,
        body: {
          upToEventSeq: await timelineOf(task.identifier, bob.credentials),
        },
      },
    );
    expect(afterHandBack.status).toBe(204);
    const [nowRead] = await inbox(workspace, bob.credentials);
    expect(nowRead?.readAt).not.toBeNull();
  });

  test("POST /api/v1/tasks/:ref/notifications/read marks only the caller's awake unread notifications on that task and is idempotent", async () => {
    const { workspace, ada, bob, cal, dan } = await team();
    const first = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "First task",
      assigneeId: bob.id,
    });
    const second = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Second task",
      assigneeId: bob.id,
    });
    await comment(workspace, ada.credentials, first.id, "Heads up @bob @cal");
    const [bobFirstBefore] = (await inbox(workspace, bob.credentials)).filter(
      (item) => item.task.id === first.id,
    );
    expect(bobFirstBefore?.readAt).toBeNull();

    const timelineSeq = async (ref: string, as: Credentials) => {
      const response = await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${ref}/timeline`,
        { as },
      );
      expect(response.status).toBe(200);
      return (response.body as { lastSeq: number }).lastSeq;
    };
    const firstSeq = await timelineSeq(first.identifier, bob.credentials);
    const firstCall = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${first.identifier}/notifications/read`,
      { as: bob.credentials, body: { upToEventSeq: firstSeq } },
    );
    expect(firstCall.status).toBe(204);

    const bobAfter = await inbox(workspace, bob.credentials);
    const readAt = bobAfter.find((item) => item.task.id === first.id)?.readAt;
    expect(readAt).not.toBeNull();
    expect(
      bobAfter.find((item) => item.task.id === second.id)?.readAt,
    ).toBeNull();
    const [calFirst] = await inbox(workspace, cal.credentials);
    expect(calFirst?.readAt).toBeNull();

    const secondCall = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${first.identifier}/notifications/read`,
      { as: bob.credentials, body: { upToEventSeq: firstSeq } },
    );
    expect(secondCall.status).toBe(204);
    const bobAgain = await inbox(workspace, bob.credentials);
    expect(bobAgain.find((item) => item.task.id === first.id)?.readAt).toBe(
      readAt,
    );

    const snoozeUntil = new Date(Date.now() + 3_600_000).toISOString();
    const bobSecond = bobAfter.find((item) => item.task.id === second.id);
    expect(bobSecond).toBeDefined();
    const snoozed = await send(
      workspace.app,
      "PATCH",
      `/api/v1/notifications/${bobSecond?.id}`,
      { as: bob.credentials, body: { snoozedUntilAt: snoozeUntil } },
    );
    expect(snoozed.status).toBe(200);
    const readSnoozed = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${second.identifier}/notifications/read`,
      {
        as: bob.credentials,
        body: {
          upToEventSeq: await timelineSeq(second.identifier, bob.credentials),
        },
      },
    );
    expect(readSnoozed.status).toBe(204);
    const withSnoozed = await inbox(
      workspace,
      bob.credentials,
      "includeSnoozed=true",
    );
    const snoozedItem = withSnoozed.find((item) => item.task.id === second.id);
    expect(snoozedItem?.snoozedUntilAt).toBe(snoozeUntil);
    expect(snoozedItem?.readAt).toBeNull();

    const hidden = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${first.identifier}/notifications/read`,
      { as: dan.credentials, body: { upToEventSeq: firstSeq } },
    );
    expect(hidden.status).toBe(404);
  });

  test("a comment that arrives after the timeline snapshot stays unread when the visit read commits", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Race check",
      assigneeId: bob.id,
    });
    await fanOut(database(workspace.pool));
    const timeline = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${task.identifier}/timeline`,
      { as: bob.credentials },
    );
    expect(timeline.status).toBe(200);
    const { lastSeq } = timeline.body as { lastSeq: number };
    await comment(workspace, ada.credentials, task.id, "Arrived after load");
    await fanOut(database(workspace.pool));

    const visit = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${task.identifier}/notifications/read`,
      { as: bob.credentials, body: { upToEventSeq: lastSeq } },
    );
    expect(visit.status).toBe(204);
    const [item] = await inbox(workspace, bob.credentials);
    expect(item?.type).toBe("taskNewComment");
    expect(item?.readAt).toBeNull();
  });

  test("the timeline lastSeq ignores events on unrelated tasks", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Focused task",
      assigneeId: bob.id,
    });
    const before = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${task.identifier}/timeline`,
      { as: bob.credentials },
    );
    expect(before.status).toBe(200);
    const { lastSeq: beforeSeq } = before.body as { lastSeq: number };
    await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Unrelated task",
    });
    const afterUnrelated = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${task.identifier}/timeline`,
      { as: bob.credentials },
    );
    expect(afterUnrelated.status).toBe(200);
    expect((afterUnrelated.body as { lastSeq: number }).lastSeq).toBe(
      beforeSeq,
    );
    await comment(workspace, ada.credentials, task.id, "Activity on this task");
    const afterComment = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${task.identifier}/timeline`,
      { as: bob.credentials },
    );
    expect(afterComment.status).toBe(200);
    expect((afterComment.body as { lastSeq: number }).lastSeq).toBeGreaterThan(
      beforeSeq,
    );
  });

  test("the timeline lastSeq still marks an old unread notification read after all events of the task are pruned", async () => {
    const { workspace, ada, bob } = await team();
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Aged task",
      assigneeId: bob.id,
    });
    await fanOut(database(workspace.pool));
    await workspace.pool.query(
      "UPDATE event SET occurred_at = now() - interval '400 days'",
    );
    await pruneExpired(database(workspace.pool));
    const remaining = await workspace.pool.query(
      "SELECT count(*)::int AS count FROM event WHERE task_id = $1",
      [task.id],
    );
    expect(remaining.rows[0]?.count).toBe(0);

    const timeline = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${task.identifier}/timeline`,
      { as: bob.credentials },
    );
    expect(timeline.status).toBe(200);
    const { lastSeq } = timeline.body as { lastSeq: number };
    expect(lastSeq).toBeGreaterThan(0);

    const visit = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${task.identifier}/notifications/read`,
      { as: bob.credentials, body: { upToEventSeq: lastSeq } },
    );
    expect(visit.status).toBe(204);
    expect(await inbox(workspace, bob.credentials, "unreadOnly=true")).toEqual(
      [],
    );
  });

  test.each([false, true])(
    "a task visit preserves a snoozed mention unless explicitly read (%s)",
    async (read) => {
      const { workspace, ada, bob } = await team();
      const task = await newTask(workspace, ada.credentials, {
        projectId: engId(workspace),
        title: "Check the timetables",
        assigneeId: bob.id,
      });
      await comment(workspace, ada.credentials, task.id, "Please check @bob");
      const [mention] = await inbox(workspace, bob.credentials);
      expect(mention?.type).toBe("taskCommentMention");
      const snooze = await send(
        workspace.app,
        "PATCH",
        `/api/v1/notifications/${mention?.id}`,
        {
          as: bob.credentials,
          body: {
            snoozedUntilAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        },
      );
      expect(snooze.status).toBe(200);
      if (read) {
        const marked = await act(
          workspace,
          bob.credentials,
          "PATCH",
          `/api/v1/notifications/${mention?.id}`,
          { read: true },
        );
        expect(marked.status).toBe(200);
      }
      await comment(
        workspace,
        ada.credentials,
        task.id,
        "There is a new schedule.",
      );
      expect(await inbox(workspace, bob.credentials)).toMatchObject([
        { type: "taskNewComment", readAt: null },
      ]);
      const timeline = await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${task.identifier}/timeline`,
        { as: bob.credentials },
      );
      expect(timeline.status).toBe(200);
      const { lastSeq } = timeline.body as { lastSeq: number };
      const visit = await send(
        workspace.app,
        "POST",
        `/api/v1/tasks/${task.identifier}/notifications/read`,
        { as: bob.credentials, body: { upToEventSeq: lastSeq } },
      );
      expect(visit.status).toBe(204);
      expect(
        await inbox(workspace, bob.credentials, "unreadOnly=true"),
      ).toEqual([]);

      await workspace.pool.query(
        "UPDATE notification SET snoozed_until_at = now() - interval '1 second' WHERE id = $1",
        [mention?.id],
      );
      expect(
        await inbox(workspace, bob.credentials, "unreadOnly=true"),
      ).toMatchObject(
        read
          ? []
          : [{ task: { id: task.id }, readAt: null, unreadMention: true }],
      );
    },
  );
});

describe("the unread mention by the agent that holds the task", () => {
  async function heldByAnAgent() {
    const setup = await team();
    const { workspace, ada, bob } = setup;
    const bot = await agentMember(workspace);
    const task = await newTask(workspace, ada.credentials, {
      projectId: engId(workspace),
      title: "Prices",
      assigneeId: bob.id,
      delegateId: bot.id,
    });
    const request = async (
      as: Credentials,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      const sent = await act(workspace, as, method, `/api/v1/${path}`, body);
      expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
      return sent.body as { id: string; lastSeq: number };
    };
    const say = (as: Credentials, body: string, parentId: string | null) =>
      request(as, "POST", `tasks/${task.id}/comments`, { body, parentId });
    const listed = async (query = "unreadOnly=true") =>
      (await inbox(workspace, bob.credentials, query))[0];
    return {
      ...setup,
      bot,
      task,
      request,
      listed,
      cue: async () => (await listed())?.holderMention ?? null,
      byAda: (body: string) => say(ada.credentials, body, null),
      byBot: (body: string) => say(bot.credentials, body, null),
      byBob: (body: string, parentId: string | null = null) =>
        say(bob.credentials, body, parentId),
      changeNotification: async (body: UpdateNotification) =>
        request(
          bob.credentials,
          "PATCH",
          `notifications/${(await listed())?.id}`,
          body,
        ),
      open: async () => {
        const path = `tasks/${task.id}`;
        const { lastSeq } = await request(
          bob.credentials,
          "GET",
          `${path}/timeline`,
        );
        await request(bob.credentials, "POST", `${path}/notifications/read`, {
          upToEventSeq: lastSeq,
        });
      },
    };
  }

  test.each(["older", "newer"])(
    "is named when the mention by another person is %s",
    async (age) => {
      const { byAda, byBot, listed } = await heldByAnAgent();
      if (age === "older") await byAda("@bob seen this?");
      const asked = await byBot("@bob **Euro** or dollar?\n\nBoth work.");
      const at = (await listed())?.createdAt;
      await byBot("@bob and which tax?");
      if (age === "newer") await byAda("@bob seen this?");
      const shown = await listed();
      expect(shown?.holderMention).toEqual({
        commentId: asked.id,
        at,
        text: "@bob Euro or dollar? Both work.",
      });
      expect(shown?.unreadMentionCommentId === asked.id).toBe(age === "newer");
    },
  );

  test("stays after the task is opened and after a reply in another thread, and ends with a reply in its own", async () => {
    const { byAda, byBob, byBot, cue, open } = await heldByAnAgent();
    const other = await byAda("@bob seen this?");
    const { id: commentId } = await byBot("@bob Euro or dollar?");
    expect(await cue()).toMatchObject({ commentId });
    await open();
    expect(await cue()).toMatchObject({ commentId });
    await byBob("Yes.", other.id);
    expect(await cue()).toMatchObject({ commentId });
    await byBob("Euro.", commentId);
    expect(await cue()).toBeNull();
  });

  test("holderMentionOnly finds it past newer groups of a full page", async () => {
    const { workspace, ada, bob, byBot, task, listed } = await heldByAnAgent();
    const { id: commentId } = await byBot("@bob Euro or dollar?");
    const newer = await newTask(workspace, ada.credentials, {
      projectId: task.projectId,
      title: "Print the flyers",
      assigneeId: bob.id,
    });
    await comment(workspace, ada.credentials, newer.id, "@bob seen this?");
    expect(await listed("limit=1")).toMatchObject({
      task: { id: newer.id },
      unreadMention: true,
      holderMention: null,
    });
    const found = await inbox(
      workspace,
      bob.credentials,
      "holderMentionOnly=true&limit=1",
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      task: { id: task.id },
      holderMention: { commentId },
    });
  });

  test("ends when the reader marks the notification as read", async () => {
    const { byBot, changeNotification, cue, listed } = await heldByAnAgent();
    await byBot("@bob Euro or dollar?");
    expect(await cue()).not.toBeNull();
    await changeNotification({ read: true });
    expect((await listed(""))?.holderMention).toBeNull();
  });

  test("leaves the unread list while the task is snoozed, and is back with new activity", async () => {
    const { byAda, byBot, changeNotification, cue, listed } =
      await heldByAnAgent();
    const { id: commentId } = await byBot("@bob Euro or dollar?");
    await changeNotification({
      snoozedUntilAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(await listed()).toBeUndefined();
    await byAda("No hurry.");
    expect(await cue()).toMatchObject({ commentId });
  });

  test("ends when the comment is deleted, and stays with its new text when the mention is edited out", async () => {
    const { bot, byBot, cue, request } = await heldByAnAgent();
    const first = await byBot("@bob Euro or dollar?");
    const second = await byBot("@bob which tax?");
    expect(await cue()).toMatchObject({ commentId: first.id });
    await request(bot.credentials, "DELETE", `comments/${first.id}`);
    expect(await cue()).toMatchObject({ commentId: second.id });
    await request(bot.credentials, "PATCH", `comments/${second.id}`, {
      body: "Which tax?",
    });
    expect(await cue()).toMatchObject({
      commentId: second.id,
      text: "Which tax?",
    });
  });

  test.each(["another agent", "a person", "nobody"])(
    "ends when %s holds the task",
    async (holder) => {
      const { workspace, ada, bob, task, byBot, cue, listed } =
        await heldByAnAgent();
      await byBot("@bob Euro or dollar?");
      expect(await cue()).not.toBeNull();
      const next = await addAgent(workspace, "next");
      await setMember(workspace, "ENG", next.id);
      const change = {
        "another agent": { delegateId: next.id },
        "a person": { delegateId: bob.id },
        nobody: { delegateId: null, assigneeId: null },
      }[holder];
      await update(workspace, ada.credentials, task.id, { ...change });
      expect(await listed()).toMatchObject({
        unreadMention: true,
        holderMention: null,
      });
    },
  );

  test("is not named when a person who holds the task mentions the reader", async () => {
    const { workspace, ada, task, byAda, listed } = await heldByAnAgent();
    await update(workspace, ada.credentials, task.id, { delegateId: ada.id });
    await byAda("@bob seen this?");
    expect(await listed()).toMatchObject({
      type: "taskCommentMention",
      holderMention: null,
    });
  });

  test("is hidden with the task once the reader has left its team", async () => {
    const { workspace, bob, byBot, cue, listed } = await heldByAnAgent();
    await byBot("@bob Euro or dollar?");
    expect(await cue()).not.toBeNull();
    await act(
      workspace,
      workspace.admin,
      "DELETE",
      `/api/v1/projects/ENG/members/${bob.id}`,
    );
    expect(await listed("includeSnoozed=true")).toBeUndefined();
  });
});
