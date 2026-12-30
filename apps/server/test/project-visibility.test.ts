import { Event, EventsPage, type Project } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { dispatchOnce, fanOut, sendDue } from "../src/events/dispatcher.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { type Credentials, dispatcherFor, send } from "./client.ts";
import {
  addAgent,
  addUser,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { type Receiver, startReceiver } from "./receiver.ts";
import {
  link,
  newTask,
  patchTask,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

async function pull(workspace: Workspace, as: Credentials) {
  const sent = await send(workspace.app, "GET", "/api/v1/events?limit=500", {
    as,
  });
  expect(sent.status).toBe(200);
  return EventsPage.parse(sent.body).data;
}

function addStatus(workspace: Workspace, key: string, name: string) {
  return send(workspace.app, "POST", `/api/v1/projects/${key}/statuses`, {
    as: workspace.admin,
    body: { name, type: "started", color: "#f2994a" },
  });
}

async function subscribe(
  workspace: Workspace,
  as: Credentials,
  url: string,
  filter: object = {},
) {
  return addOlderWebhook(workspace, as, { url, filter });
}

async function delivered(workspace: Workspace, receiver: Receiver) {
  await dispatchOnce(dispatcherFor(workspace));
  return receiver.received
    .map((delivery) => Event.parse(JSON.parse(delivery.body)))
    .sort((a, b) => a.seq - b.seq);
}

function statusNames(events: readonly Event[], project: Project) {
  return events
    .filter(
      (event) =>
        event.type === "status.created" && event.projectId === project.id,
    )
    .map((event) =>
      event.type === "status.created" ? event.data.object.name : "",
    );
}

describe("GET /events for project members", () => {
  test("a member sees their projects' events, member changes included, and nothing of other projects", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    const eng = await createProject(workspace, workspace.admin, "ENG");
    await createProject(workspace, workspace.admin, "OPS");
    await setMember(workspace, "ENG", mia.id);
    const seen = await pull(workspace, mia.credentials);
    expect(new Set(seen.map((event) => event.projectId))).toEqual(
      new Set([null, eng.id]),
    );
    expect(
      seen
        .filter((event) => event.projectId === eng.id)
        .map((event) => event.type),
    ).toEqual([
      "project.created",
      "project.member_added",
      ...Array(5).fill("status.created"),
      "project.member_added",
    ]);
    const outsider = await pull(workspace, noah.credentials);
    expect(outsider.map((event) => [event.type, event.subject.id])).toEqual([
      ["actor.created", noah.id],
    ]);
  });

  test("a removed member sees the event about their own removal and nothing else of the project", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    const eng = await createProject(workspace, workspace.admin, "ENG");
    await setMember(workspace, "ENG", mia.id);
    await setMember(workspace, "ENG", noah.id);
    for (const leaver of [mia, noah]) {
      await send(
        workspace.app,
        "DELETE",
        `/api/v1/projects/ENG/members/${leaver.id}`,
        { as: workspace.admin },
      );
    }
    await addStatus(workspace, "ENG", "Review");
    const seen = await pull(workspace, mia.credentials);
    expect(
      seen
        .filter((event) => event.projectId === eng.id)
        .map((event) => [
          event.type,
          "object" in event.data ? event.data.object : null,
        ]),
    ).toEqual([
      [
        "project.member_removed",
        expect.objectContaining({
          actor: expect.objectContaining({ id: mia.id }),
        }),
      ],
    ]);
  });
});

async function adminWithWebhook(
  workspace: Workspace,
  receiver: Receiver,
  types: string[],
) {
  const member = await adminWhoIsNotAnOwner(workspace, "mia");
  await subscribe(workspace, member.credentials, receiver.url, { types });
  return member;
}

describe("older webhook payloads for team members", () => {
  test("a webhook's task.unblocked names a blocker its owner cannot read only as a hidden placeholder", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const mia = await adminWithWebhook(workspace, receiver, ["task.unblocked"]);
    const eng = await createProject(workspace, workspace.admin, "ENG");
    const sec = await createProject(workspace, workspace.admin, "SEC");
    await setMember(workspace, "ENG", mia.id);
    const waiting = await newTask(workspace, workspace.admin, {
      projectId: eng.id,
      title: "Waiting",
    });
    const blocker = await newTask(workspace, workspace.admin, {
      projectId: sec.id,
      title: "Secret blocker",
    });
    await link(workspace, workspace.admin, waiting.id, blocker.id);
    written(
      await patchTask(workspace, workspace.admin, blocker.id, {
        statusId: await statusIdOf(workspace, "SEC", "completed"),
      }),
    );
    const events = await delivered(workspace, receiver);
    expect(
      events.map((event) =>
        event.type === "task.unblocked" ? event.data.blockers : null,
      ),
    ).toEqual([[{ id: blocker.id, hidden: true }]]);
    expect(
      receiver.received.map((delivery) => delivery.body).join(),
    ).not.toMatch(/Secret|SEC-/);
  });

  test("a delivery queued before its owner left the Team is not sent and ends dead as not-visible", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const mia = await adminWithWebhook(workspace, receiver, ["task.created"]);
    const eng = await createProject(workspace, workspace.admin, "ENG");
    await setMember(workspace, "ENG", mia.id);
    await newTask(workspace, workspace.admin, {
      projectId: eng.id,
      title: "Rotate the keys",
    });
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    await send(
      workspace.app,
      "DELETE",
      `/api/v1/projects/ENG/members/${mia.id}`,
      { as: workspace.admin },
    );
    expect(await sendDue(deps)).toBe(1);
    expect(receiver.received).toEqual([]);
    const { rows } = await workspace.pool.query(
      `SELECT d.state, d.attempt, d.last_error, s.disabled_reason
       FROM webhook_delivery d JOIN webhook_subscription s ON s.id = d.subscription_id`,
    );
    expect(rows).toEqual([
      {
        state: "dead",
        attempt: 1,
        last_error: "not-visible",
        disabled_reason: null,
      },
    ]);
  });

  test("a ping reaches a webhook whose owner is a member of no Team", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const creator = await addUser(workspace, "mia", "admin");
    const { id } = await subscribe(
      workspace,
      creator.credentials,
      receiver.url,
      {
        types: ["task.created"],
      },
    );
    const pinged = await send(
      workspace.app,
      "POST",
      `/api/v1/webhooks/${id}/ping`,
      { as: creator.credentials },
    );
    expect(pinged.status).toBe(202);
    expect(
      (await delivered(workspace, receiver)).map((event) => event.type),
    ).toEqual(["webhook.ping"]);
  });

  test("a removed member's webhook receives the event about their own removal", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const mia = await adminWithWebhook(workspace, receiver, [
      "project.member_removed",
    ]);
    await createProject(workspace, workspace.admin, "ENG");
    await setMember(workspace, "ENG", mia.id);
    await send(
      workspace.app,
      "DELETE",
      `/api/v1/projects/ENG/members/${mia.id}`,
      { as: workspace.admin },
    );
    expect(
      (await delivered(workspace, receiver)).map((event) => event.type),
    ).toEqual(["project.member_removed"]);
  });

  test("an agent joining a project sends agent.project_access_changed to an admin's webhook and not to a fellow member's", async () => {
    const workspace = await setUpWorkspace();
    const memberReceiver = await startReceiver();
    const adminReceiver = await startReceiver();
    const types = ["agent.project_access_changed"];
    const mia = await adminWithWebhook(workspace, memberReceiver, types);
    await send(workspace.app, "PATCH", `/api/v1/users/${mia.id}`, {
      as: workspace.admin,
      body: { role: "member" },
    });
    await subscribe(workspace, workspace.admin, adminReceiver.url, { types });
    const eng = await createProject(workspace, workspace.admin, "ENG");
    await setMember(workspace, "ENG", mia.id);
    const coder = await addAgent(workspace, "coder");
    await setMember(workspace, "ENG", coder.id);
    expect(await delivered(workspace, memberReceiver)).toEqual([]);
    expect(
      (await delivered(workspace, adminReceiver)).map((event) => [
        event.subject.id,
        event.data,
      ]),
    ).toEqual([
      [coder.id, { addedProjectIds: [eng.id], removedProjectIds: [] }],
    ]);
  });
});

describe("webhook project visibility and filter", () => {
  test("an owner who becomes an admin still receives events only from joined teams and outside teams", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    const eng = await createProject(workspace, workspace.admin, "ENG");
    const ops = await createProject(workspace, workspace.admin, "OPS");
    const receiver = await startReceiver();
    await subscribe(workspace, ada.credentials, receiver.url);
    await send(workspace.app, "PATCH", `/api/v1/users/${ada.id}`, {
      as: workspace.admin,
      body: { workspaceRole: "admin" },
    });
    await setMember(workspace, "ENG", ada.id);
    await addStatus(workspace, "ENG", "Review");
    await addStatus(workspace, "OPS", "Review");
    const events = await delivered(workspace, receiver);
    expect(events.map((event) => event.type)).toEqual([
      "actor.updated",
      "project.member_added",
      "status.created",
    ]);
    expect(statusNames(events, eng)).toEqual(["Review"]);
    expect(statusNames(events, ops)).toEqual([]);
  });

  test("filter.projectIds limits a subscription to those projects", async () => {
    const workspace = await setUpWorkspace();
    const eng = await createProject(workspace, workspace.admin, "ENG");
    const ops = await createProject(workspace, workspace.admin, "OPS");
    const narrow = await startReceiver();
    const wide = await startReceiver();
    const hook = await subscribe(workspace, workspace.admin, narrow.url, {
      projectIds: [eng.id],
    });
    expect(hook.filter).toEqual({
      types: [],
      projectIds: [eng.id],
      involvesOwner: false,
    });
    const all = await subscribe(workspace, workspace.admin, wide.url);
    expect(all.filter).toEqual({
      types: [],
      projectIds: [],
      involvesOwner: false,
    });
    await addUser(workspace, "mia");
    await addStatus(workspace, "ENG", "Review");
    await addStatus(workspace, "OPS", "Review");
    const narrowEvents = await delivered(workspace, narrow);
    expect(narrowEvents.map((event) => [event.type, event.projectId])).toEqual([
      ["status.created", eng.id],
    ]);
    const wideEvents = await delivered(workspace, wide);
    expect(wideEvents.map((event) => [event.type, event.projectId])).toEqual([
      ["actor.created", null],
      ["status.created", eng.id],
      ["status.created", ops.id],
    ]);
  });
});
