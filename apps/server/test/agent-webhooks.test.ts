import {
  Event,
  EventsPage,
  WebhookSubscription,
  WebhookWithSecret,
} from "@resolay/schema";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { type Credentials, dispatcherFor, send } from "./client.ts";
import {
  addAgent,
  addAgentCreatedBy,
  agentToken,
  joinAsOwner,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { type Receiver, startReceiver } from "./receiver.ts";
import {
  eventsAfter,
  lastSeq,
  link,
  newTask,
  patchTask,
  person,
  projectWithStatuses,
  type TestProject,
} from "./task-fixtures.ts";

type Someone = { credentials: Credentials; id: string; handle: string };

function setWebhook(
  workspace: Workspace,
  as: Credentials,
  agentId: string,
  url: string,
) {
  return send(workspace.app, "PUT", `/api/v1/agents/${agentId}/webhook`, {
    as,
    body: { url },
  });
}

async function agentWithWebhook(
  workspace: Workspace,
  handle: string,
): Promise<Someone & { receiver: Receiver }> {
  const agent = await addAgent(workspace, handle);
  const receiver = await startReceiver();
  const sent = await setWebhook(
    workspace,
    workspace.admin,
    agent.id,
    receiver.url,
  );
  expect(sent.status).toBe(201);
  return {
    id: agent.id,
    handle,
    credentials: await agentToken(workspace, agent),
    receiver,
  };
}

async function deliveredAfter(
  workspace: Workspace,
  receiver: Receiver,
  after: number,
): Promise<Event[]> {
  await dispatchOnce(dispatcherFor(workspace));
  return receiver.received
    .map((delivery) => Event.parse(JSON.parse(delivery.body)))
    .filter((event) => event.seq > after && event.type !== "webhook.ping")
    .sort((a, b) => a.seq - b.seq);
}

function comment(
  workspace: Workspace,
  as: Credentials,
  ref: string,
  body: string,
) {
  return send(workspace.app, "POST", `/api/v1/tasks/${ref}/comments`, {
    as,
    body: { body },
  });
}

function involvedPer04(events: readonly Event[], agentId: string): number[] {
  const holders = new Map<string, string | null>();
  const involved: number[] = [];
  for (const event of events) {
    const byOther = event.actor.id !== agentId;
    let isInvolved = false;
    switch (event.type) {
      case "task.assigned":
        isInvolved = [
          event.data.assignee.previous?.id,
          event.data.assignee.current?.id,
        ].some((id) => id === agentId);
        break;
      case "task.delegated":
        isInvolved = [
          event.data.delegate.previous?.id,
          event.data.delegate.current?.id,
        ].some((id) => id === agentId);
        break;
      case "task.unblocked":
      case "task.children_resolved":
        isInvolved = event.data.object.holderId === agentId;
        break;
      case "task.updated":
        isInvolved =
          "statusId" in event.data.previous &&
          event.data.object.holderId === agentId &&
          byOther;
        break;
      case "comment.created":
        isInvolved =
          event.data.mentions.some((id) => id === agentId) ||
          (holders.get(event.data.object.taskId) === agentId && byOther);
        break;
      case "comment.updated":
      case "comment.deleted":
        isInvolved = event.data.mentions.some((id) => id === agentId);
        break;
      case "agent.project_access_changed":
        isInvolved = event.subject.id === agentId;
        break;
    }
    if (event.type.startsWith("task.") && "object" in event.data) {
      const object = event.data.object as { id: string; holderId: unknown };
      holders.set(object.id, object.holderId as string | null);
    }
    if (isInvolved) involved.push(event.seq);
  }
  return involved;
}

describe("an agent's webhook", () => {
  test("a workspace admin sets an agent's webhook URL: the first PUT creates a subscription that involves the agent and shows the secret once, a later PUT changes the URL and shows no secret", async () => {
    const workspace = await setUpWorkspace();
    const agent = await addAgent(workspace, "coder");

    const created = await setWebhook(
      workspace,
      workspace.admin,
      agent.id,
      "http://127.0.0.1/coder",
    );
    expect(created.status).toBe(201);
    const withSecret = WebhookWithSecret.parse(created.body);
    expect(withSecret.secret).toMatch(/^whsec_/);
    expect(withSecret).toMatchObject({
      ownerId: agent.id,
      url: "http://127.0.0.1/coder",
      filter: { types: [], projectIds: [], involvesOwner: true },
      disabledReason: null,
    });

    const changed = await setWebhook(
      workspace,
      workspace.admin,
      agent.id,
      "http://127.0.0.1/coder-2",
    );
    expect(changed.status).toBe(200);
    expect(changed.body).not.toHaveProperty("secret");
    expect(WebhookSubscription.parse(changed.body)).toMatchObject({
      id: withSecret.id,
      url: "http://127.0.0.1/coder-2",
    });

    const read = await send(
      workspace.app,
      "GET",
      `/api/v1/agents/${agent.id}/webhook`,
      { as: workspace.admin },
    );
    expect(read.status).toBe(200);
    expect(read.body).not.toHaveProperty("secret");
    expect(WebhookSubscription.parse(read.body).id).toBe(withSecret.id);
  });

  test("only a workspace admin manages an agent's webhook; the member who created the agent before, another member and the agent's own token get 403", async () => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const agent = await addAgentCreatedBy(workspace, alice, "coder");
    const token = await agentToken(workspace, agent);
    const url = "http://127.0.0.1/coder";

    for (const as of [alice.credentials, bob.credentials, token]) {
      expect((await setWebhook(workspace, as, agent.id, url)).status).toBe(403);
      const read = await send(
        workspace.app,
        "GET",
        `/api/v1/agents/${agent.id}/webhook`,
        { as },
      );
      expect(read.status).toBe(403);
    }
    expect(
      (await setWebhook(workspace, workspace.admin, agent.id, url)).status,
    ).toBe(201);
  });

  test("a webhook URL on a blocked address is refused with 422", async () => {
    const workspace = await setUpWorkspace();
    const agent = await addAgent(workspace, "coder");
    const sent = await setWebhook(
      workspace,
      workspace.admin,
      agent.id,
      "http://10.0.0.1/hook",
    );
    expect(sent.status).toBe(422);
  });

  test("involvesOwner true cannot be set through /webhooks, and a workspace admin changing an agent webhook's filter there keeps it true", async () => {
    const workspace = await setUpWorkspace();
    const refused = await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: {
        resource: "workspace",
        url: "https://hooks.example.test/",
        filter: { types: [], projectIds: [], involvesOwner: true },
      },
    });
    expect(refused.status).toBe(400);

    const agent = await addAgent(workspace, "coder");
    const hook = WebhookWithSecret.parse(
      (
        await setWebhook(
          workspace,
          workspace.admin,
          agent.id,
          "http://127.0.0.1/coder",
        )
      ).body,
    );
    const changed = await send(
      workspace.app,
      "PATCH",
      `/api/v1/webhooks/${hook.id}`,
      {
        as: workspace.admin,
        body: { filter: { types: ["task.*"], projectIds: [] } },
      },
    );
    expect(changed.status).toBe(200);
    expect(WebhookSubscription.parse(changed.body).filter).toEqual({
      types: ["task.*"],
      projectIds: [],
      involvesOwner: true,
    });
  });

  test("deleting an agent's webhook removes it: GET then answers 404 and a new PUT shows a new secret", async () => {
    const workspace = await setUpWorkspace();
    const agent = await addAgent(workspace, "coder");
    const url = "http://127.0.0.1/coder";
    const first = WebhookWithSecret.parse(
      (await setWebhook(workspace, workspace.admin, agent.id, url)).body,
    );
    const path = `/api/v1/agents/${agent.id}/webhook`;
    const deleted = await send(workspace.app, "DELETE", path, {
      as: workspace.admin,
    });
    expect(deleted.status).toBe(204);
    expect(
      (await send(workspace.app, "GET", path, { as: workspace.admin })).status,
    ).toBe(404);
    const again = await setWebhook(workspace, workspace.admin, agent.id, url);
    expect(again.status).toBe(201);
    expect(WebhookWithSecret.parse(again.body).secret).not.toBe(first.secret);
  });
});

describe("events that involve an agent", () => {
  test("an agent's webhook receives hand-offs to and from it, comments by others on a task it holds, mentions, status changes by others on a task it holds, unblocked and children_resolved on tasks it holds, and its own access change, and nothing else", async () => {
    const workspace = await setUpWorkspace();
    const alice = { ...(await person(workspace, "alice")), handle: "alice" };
    const eng = await projectWithStatuses(workspace, alice.credentials, "ENG");
    await joinAsOwner(workspace, eng.key);
    const coder = await agentWithWebhook(workspace, "coder");
    const from = await lastSeq(workspace);
    await setMember(workspace, "ENG", coder.id, "member", alice.credentials);

    const held = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Held",
      assigneeId: alice.id,
      delegateId: coder.id,
    });
    const other = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Not held",
      assigneeId: alice.id,
    });
    const blocker = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Blocker",
      parentId: held.id,
    });
    expect(
      (await link(workspace, alice.credentials, held.id, blocker.id)).status,
    ).toBe(201);
    expect(
      (await comment(workspace, alice.credentials, held.id, "Any news?"))
        .status,
    ).toBe(201);
    expect(
      (await comment(workspace, coder.credentials, held.id, "Working on it."))
        .status,
    ).toBe(201);
    expect(
      (await comment(workspace, alice.credentials, other.id, "Unrelated."))
        .status,
    ).toBe(201);
    expect(
      (
        await comment(
          workspace,
          alice.credentials,
          other.id,
          "@coder can you look?",
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await patchTask(workspace, alice.credentials, held.id, {
          statusId: eng.statuses.started,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await patchTask(workspace, coder.credentials, blocker.id, {
          statusId: eng.statuses.done,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await patchTask(workspace, coder.credentials, held.id, {
          delegateId: null,
          handoffNote: "Done.",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await patchTask(workspace, alice.credentials, other.id, {
          statusId: eng.statuses.started,
        })
      ).status,
    ).toBe(200);

    const delivered = await deliveredAfter(workspace, coder.receiver, from);
    expect(delivered.map((event) => event.type)).toEqual([
      "agent.project_access_changed",
      "task.delegated",
      "comment.created",
      "comment.created",
      "task.updated",
      "task.unblocked",
      "task.children_resolved",
      "task.delegated",
    ]);
    const all = await eventsAfter(workspace, from, "*");
    expect(delivered.map((event) => event.seq)).toEqual(
      involvedPer04(all, coder.id),
    );
  });

  test("an agent that is the assignee hears that its delegate gave the task back through the note", async () => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const eng = await projectWithStatuses(workspace, alice.credentials, "ENG");
    const coder = await agentWithWebhook(workspace, "coder");
    await setMember(workspace, "ENG", coder.id, "member", alice.credentials);
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Ship",
      assigneeId: coder.id,
      delegateId: alice.id,
    });
    const from = await lastSeq(workspace);
    const givenBack = await patchTask(workspace, alice.credentials, task.id, {
      delegateId: null,
      handoffNote: "Use the red paint.",
    });
    expect(givenBack.status).toBe(200);
    const delivered = await deliveredAfter(workspace, coder.receiver, from);
    expect(delivered.map((event) => event.type)).toEqual(["comment.created"]);
  });

  test("a hand-off context names a neighbor in a project the agent has not joined only as a hidden placeholder, while a workspace owner who joined both teams reads it", async () => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const eng = await projectWithStatuses(workspace, alice.credentials, "ENG");
    const ops = await projectWithStatuses(workspace, alice.credentials, "OPS");
    await joinAsOwner(workspace, "ENG");
    await joinAsOwner(workspace, "OPS");
    const coder = await agentWithWebhook(workspace, "coder");
    await setMember(workspace, "ENG", coder.id, "member", alice.credentials);
    const from = await lastSeq(workspace);
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Ship",
      assigneeId: alice.id,
    });
    const outside = await newTask(workspace, alice.credentials, {
      projectId: ops.id,
      title: "Ops prep",
    });
    expect(
      (await link(workspace, alice.credentials, task.id, outside.id)).status,
    ).toBe(201);
    expect(
      (
        await patchTask(workspace, alice.credentials, task.id, {
          delegateId: coder.id,
          handoffNote: "Go.",
        })
      ).status,
    ).toBe(200);

    const contextIn = (events: readonly Event[]) => {
      const delegated = events.find(
        (event) => event.type === "task.delegated" && event.taskId === task.id,
      );
      if (delegated?.type !== "task.delegated" || !delegated.data.context) {
        throw new Error("no task.delegated with a context");
      }
      return delegated.data.context;
    };
    const asAgent = contextIn(
      await deliveredAfter(workspace, coder.receiver, from),
    );
    expect(asAgent.graph.blockers).toEqual([{ id: outside.id, hidden: true }]);
    const polled = await send(
      workspace.app,
      "GET",
      `/api/v1/events?after=${from}&types=task.delegated`,
      { as: coder.credentials },
    );
    expect(polled.status).toBe(200);
    expect(
      contextIn(EventsPage.parse(polled.body).data).graph.blockers,
    ).toEqual([{ id: outside.id, hidden: true }]);
    const asAdmin = contextIn(await eventsAfter(workspace, from, "task.*"));
    expect(asAdmin.graph.blockers).toMatchObject([
      { id: outside.id, title: "Ops prep" },
    ]);
  });
});

type Write =
  | { kind: "delegate"; by: number; task: number; to: number | null }
  | { kind: "assign"; by: number; task: number; to: number }
  | { kind: "comment"; by: number; task: number; mention: number | null }
  | { kind: "status"; by: number; task: number; done: boolean };

const actors = 4;
const tasks = 3;
const someone = fc.integer({ min: 0, max: actors - 1 });
const aTask = fc.integer({ min: 0, max: tasks - 1 });
const aWrite: fc.Arbitrary<Write> = fc.oneof(
  fc.record({
    kind: fc.constant("delegate" as const),
    by: someone,
    task: aTask,
    to: fc.option(someone, { nil: null }),
  }),
  fc.record({
    kind: fc.constant("assign" as const),
    by: someone,
    task: aTask,
    to: someone,
  }),
  fc.record({
    kind: fc.constant("comment" as const),
    by: someone,
    task: aTask,
    mention: fc.option(someone, { nil: null }),
  }),
  fc.record({
    kind: fc.constant("status" as const),
    by: someone,
    task: aTask,
    done: fc.boolean(),
  }),
);

function perform(
  workspace: Workspace,
  project: TestProject,
  people: readonly Someone[],
  taskIds: readonly string[],
  write: Write,
) {
  const by = people[write.by] as Someone;
  const ref = taskIds[write.task] as string;
  switch (write.kind) {
    case "delegate":
      return patchTask(workspace, by.credentials, ref, {
        delegateId: write.to === null ? null : people[write.to]?.id,
        handoffNote: "Over to you.",
      });
    case "assign":
      return patchTask(workspace, by.credentials, ref, {
        assigneeId: people[write.to]?.id,
      });
    case "comment":
      return comment(
        workspace,
        by.credentials,
        ref,
        write.mention === null
          ? "A note."
          : `Ping @${people[write.mention]?.handle}.`,
      );
    case "status":
      return patchTask(workspace, by.credentials, ref, {
        statusId: write.done ? project.statuses.done : project.statuses.started,
      });
  }
}

describe("involvesOwner under concurrency", () => {
  test("random hand-offs, assignments, comments, mentions, and status changes, sent four at a time by people and agents: each agent's webhook receives exactly the events that involve it, none missed and none extra, in order", {
    timeout: 300_000,
  }, async () => {
    const workspace = await setUpWorkspace();
    const alice = { ...(await person(workspace, "alice")), handle: "alice" };
    const bob = { ...(await person(workspace, "bob")), handle: "bob" };
    const project = await projectWithStatuses(
      workspace,
      alice.credentials,
      "ENG",
    );
    await joinAsOwner(workspace, project.key);
    await setMember(workspace, "ENG", bob.id, "member", alice.credentials);
    const coder = await agentWithWebhook(workspace, "coder");
    const reviewer = await agentWithWebhook(workspace, "reviewer");
    await setMember(workspace, "ENG", coder.id, "member", alice.credentials);
    await setMember(workspace, "ENG", reviewer.id, "member", alice.credentials);
    const people: Someone[] = [alice, bob, coder, reviewer];

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(aWrite, { minLength: 1, maxLength: 4 }), {
          minLength: 1,
          maxLength: 6,
        }),
        async (batches) => {
          const from = await lastSeq(workspace);
          const taskIds: string[] = [];
          for (let i = 0; i < tasks; i++) {
            const created = await newTask(workspace, alice.credentials, {
              projectId: project.id,
              title: `Task ${i}`,
              assigneeId: alice.id,
            });
            taskIds.push(created.id);
          }
          for (const batch of batches) {
            const sent = await Promise.all(
              batch.map((write) =>
                perform(workspace, project, people, taskIds, write),
              ),
            );
            for (const each of sent) {
              expect(each.status, JSON.stringify(each.body)).toBeLessThan(500);
            }
          }
          const all = await eventsAfter(workspace, from, "*");
          for (const agent of [coder, reviewer]) {
            const delivered = await deliveredAfter(
              workspace,
              agent.receiver,
              from,
            );
            expect(delivered.map((event) => event.seq)).toEqual(
              involvedPer04(all, agent.id),
            );
          }
        },
      ),
      { numRuns: 15 },
    );
  });
});
