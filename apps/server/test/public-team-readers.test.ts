import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  ActorId,
  ActorSummary,
  ConnectionEvent,
  EventsPage,
  Notification,
  NotificationId,
  type ProjectId,
  PushPayload,
  page,
  type TeamVisibility,
} from "@resolay/schema";
import { asc, eq } from "drizzle-orm";
import { SMTPServer } from "smtp-server";
import { expect, onTestFinished, test } from "vitest";
import { database } from "../src/db/client.ts";
import { shownNotifications } from "../src/db/notifications.ts";
import { toProjectSnapshot } from "../src/db/projects.ts";
import { event, project } from "../src/db/schema.ts";
import { readingSubscribersAfter } from "../src/db/subscriptions.ts";
import { findUser } from "../src/db/users.ts";
import { emailDelivery, queueEmailDigests } from "../src/email/digest.ts";
import { dispatchOnce, fanOut, sendDue } from "../src/events/dispatcher.ts";
import { newEvent, transactWithEvents } from "../src/events/log.ts";
import {
  matchableColumns,
  subscriptionMatches,
  type Viewer,
  visibleColumns,
  visibleCondition,
  visibleTo,
} from "../src/events/matching.ts";
import { publicTeamIds, viewerOf } from "../src/events/viewer.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { dispatcherFor, send } from "./client.ts";
import {
  addAgent,
  addUser,
  adminId,
  agentToken,
  createProject,
  joinAsOwner,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  deviceOf,
  pushPerson,
  pushWorkspace,
  subscribe,
} from "./push-fixtures.ts";
import { startReceiver } from "./receiver.ts";
import {
  act,
  commentOn,
  inboxOf,
  link,
  newTask,
  patchTask,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

const memberScopes = ["read", "tasks:write", "comments:write"];
const adminScopes = [...memberScopes, "admin"];
const mcpHeaders = { "Resolay-Client": "mcp" };

type Access = NonNullable<Parameters<typeof send>[3]>;

async function setVisibility(
  { pool }: Workspace,
  teamId: ProjectId,
  byId: string,
  to: TeamVisibility,
): Promise<number> {
  const db = database(pool);
  const { seqs } = await transactWithEvents(db, async (tx) => {
    const [before] = await tx
      .select()
      .from(project)
      .where(eq(project.id, teamId));
    if (!before) throw new Error("Team is missing");
    const [after] = await tx
      .update(project)
      .set({ visibility: to })
      .where(eq(project.id, teamId))
      .returning();
    if (!after) throw new Error("Team update failed");
    return {
      result: after,
      events: [
        newEvent(
          "project.updated",
          { id: byId, kind: "human" },
          { type: "project", id: teamId },
          {
            object: toProjectSnapshot(after),
            previous: { visibility: before.visibility },
          },
          after.id,
        ),
      ],
    };
  });
  const [seq] = seqs;
  if (seq === undefined) throw new Error("Visibility event was not appended");
  await pool.query("UPDATE event SET team_public = true WHERE seq = $1", [seq]);
  return seq;
}

async function teamEventSeqs(
  workspace: Workspace,
  access: Access,
  teamId: string,
): Promise<number[]> {
  const res = await send(
    workspace.app,
    "GET",
    "/api/v1/events?limit=500",
    access,
  );
  expect(res.status, res.text).toBe(200);
  return EventsPage.parse(res.body)
    .data.filter((each) => each.projectId === teamId)
    .map((each) => each.seq);
}

async function assertVisibleParity(workspace: Workspace, viewer: Viewer) {
  const db = database(workspace.pool);
  const reader = {
    ...viewer,
    projectIds: new Set(viewer.projectIds),
    publicProjectIds: new Set(viewer.publicProjectIds),
    hiddenProjectIds: [],
    deletedMemberships: [],
    deletedPublicProjectIds: [],
  };
  const all = await db
    .select(visibleColumns)
    .from(event)
    .orderBy(asc(event.seq));
  const fromMemory = all
    .filter((row) => visibleTo(viewer, row))
    .map((row) => row.seq);
  const fromSql = (
    await db
      .select({ seq: event.seq })
      .from(event)
      .where(visibleCondition(reader, undefined))
      .orderBy(asc(event.seq))
  ).map((row) => row.seq);
  expect(fromSql).toEqual(fromMemory);
  return fromSql;
}

async function smtpSink() {
  const received: { to: string[]; body: string }[] = [];
  const server = new SMTPServer({
    disabledCommands: ["STARTTLS", "AUTH"],
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        received.push({
          to: session.envelope.rcptTo.map(({ address }) => address),
          body: Buffer.concat(chunks).toString("utf8"),
        });
        callback();
      });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const { port } = server.server.address() as AddressInfo;
  return {
    received,
    delivery: emailDelivery(
      {
        smtpUrl: new URL(`smtp://127.0.0.1:${port}`),
        from: "Resolay <resolay@example.test>",
      },
      0,
    ),
  };
}

test("GET /events follows public periods and current visibility, preserves own removal, and keeps public visits out of tokens without admin, MCP, agents and older webhooks", async () => {
  const workspace = await setUpWorkspace();
  const lead = await addUser(workspace, "lead");
  const noah = await addUser(workspace, "noah");
  const eva = await addUser(workspace, "eva");
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const bot = await addAgent(workspace, "bot");
  const ops = await createProject(workspace, lead.credentials, "OPS");
  const task = await newTask(workspace, lead.credentials, {
    projectId: ops.id,
    title: "Before public",
  });
  await setMember(workspace, "OPS", noah.id, "member", lead.credentials);
  await setMember(workspace, "OPS", eva.id, "member", lead.credentials);
  await act(
    workspace,
    lead.credentials,
    "DELETE",
    `/api/v1/teams/OPS/members/${noah.id}`,
  );
  const db = database(workspace.pool);
  const [noahRemovalRow] = await db
    .select({ seq: event.seq })
    .from(event)
    .where(eq(event.type, "project.member_removed"));
  if (!noahRemovalRow) throw new Error("Removal event missing");
  const noahRemoval = noahRemovalRow.seq;

  const noahSession: Access = { as: noah.credentials };
  const evaSession: Access = { as: eva.credentials };
  const adaSession: Access = { as: ada.credentials };
  const adaAdminToken: Access = {
    as: await personalToken(workspace, ada.credentials, adminScopes),
  };
  const noahToken: Access = {
    as: await personalToken(workspace, noah.credentials, memberScopes),
  };
  const noahMcp: Access = { as: noah.credentials, headers: mcpHeaders };
  const adaMemberToken: Access = {
    as: await personalToken(workspace, ada.credentials, memberScopes),
  };
  const adaMcp: Access = { as: ada.credentials, headers: mcpHeaders };
  const botAccess: Access = { as: await agentToken(workspace, bot) };
  const rootMcp: Access = {
    as: await oauthToken(workspace, await adminId(workspace)),
    mcpEndpoint: "/mcp",
  };

  expect(await teamEventSeqs(workspace, noahSession, ops.id)).toEqual([
    noahRemoval,
  ]);
  expect(await teamEventSeqs(workspace, adaSession, ops.id)).toEqual([]);
  expect(await teamEventSeqs(workspace, adaAdminToken, ops.id)).toEqual([]);

  const open1 = await setVisibility(workspace, ops.id, lead.id, "public");
  await commentOn(workspace, lead.credentials, task.id, "Public comment 1");
  await act(
    workspace,
    lead.credentials,
    "DELETE",
    `/api/v1/teams/OPS/members/${eva.id}`,
  );
  await commentOn(workspace, lead.credentials, task.id, "After eva removed");
  const public1 = (
    await db
      .select({ seq: event.seq })
      .from(event)
      .where(eq(event.projectId, ops.id))
      .orderBy(asc(event.seq))
  )
    .filter((row) => row.seq >= open1)
    .map((row) => row.seq);
  expect(public1.length).toBe(4);
  const evaRemoval = public1[2];
  if (evaRemoval === undefined) throw new Error("Eva removal missing");

  expect(await teamEventSeqs(workspace, noahSession, ops.id)).toEqual([
    noahRemoval,
    ...public1,
  ]);
  expect(await teamEventSeqs(workspace, evaSession, ops.id)).toEqual(public1);
  expect(await teamEventSeqs(workspace, adaSession, ops.id)).toEqual(public1);
  expect(await teamEventSeqs(workspace, adaAdminToken, ops.id)).toEqual(
    public1,
  );

  expect(await teamEventSeqs(workspace, noahToken, ops.id)).toEqual([
    noahRemoval,
  ]);
  expect(await teamEventSeqs(workspace, noahMcp, ops.id)).toEqual([
    noahRemoval,
  ]);
  for (const access of [adaMemberToken, adaMcp, botAccess, rootMcp]) {
    expect(await teamEventSeqs(workspace, access, ops.id)).toEqual([]);
  }

  for (const id of [noah.id, eva.id, ada.id, bot.id]) {
    const publicTeams = await publicTeamIds(db);
    await assertVisibleParity(workspace, await viewerOf(db, id, publicTeams));
    await assertVisibleParity(workspace, await viewerOf(db, id));
  }

  const legacyOf = async (actorId: string) => {
    const rows = await db
      .select(matchableColumns)
      .from(event)
      .where(eq(event.projectId, ops.id))
      .orderBy(asc(event.seq));
    const hook = {
      id: randomUUID(),
      filter: { types: [], projectIds: [] },
      resource: "legacy" as const,
      owner: await viewerOf(db, actorId),
    };
    return rows
      .filter((row) => subscriptionMatches(hook, row))
      .map((row) => row.seq);
  };
  expect(await legacyOf(noah.id)).toEqual([]);
  expect(await legacyOf(ada.id)).toEqual([]);

  const close1 = await setVisibility(workspace, ops.id, lead.id, "private");
  await commentOn(workspace, lead.credentials, task.id, "Private again");

  expect(await teamEventSeqs(workspace, noahSession, ops.id)).toEqual([
    noahRemoval,
  ]);
  expect(await teamEventSeqs(workspace, evaSession, ops.id)).toEqual([
    evaRemoval,
  ]);
  expect(await teamEventSeqs(workspace, adaSession, ops.id)).toEqual([]);
  expect(await teamEventSeqs(workspace, adaAdminToken, ops.id)).toEqual([]);

  const open2 = await setVisibility(workspace, ops.id, lead.id, "public");
  await commentOn(workspace, lead.credentials, task.id, "Public comment 2");
  const public2 = (
    await db
      .select({ seq: event.seq })
      .from(event)
      .where(eq(event.projectId, ops.id))
      .orderBy(asc(event.seq))
  )
    .filter((row) => row.seq >= open2)
    .map((row) => row.seq);
  expect(public2.length).toBe(2);

  const allPublic = [...public1, close1, ...public2];
  expect(await teamEventSeqs(workspace, noahSession, ops.id)).toEqual([
    noahRemoval,
    ...allPublic,
  ]);
  expect(await teamEventSeqs(workspace, evaSession, ops.id)).toEqual(allPublic);
  expect(await teamEventSeqs(workspace, adaSession, ops.id)).toEqual(allPublic);
  expect(await teamEventSeqs(workspace, adaAdminToken, ops.id)).toEqual(
    allPublic,
  );
  expect(await teamEventSeqs(workspace, noahToken, ops.id)).toEqual([
    noahRemoval,
  ]);
  expect(await teamEventSeqs(workspace, noahMcp, ops.id)).toEqual([
    noahRemoval,
  ]);
  expect(await teamEventSeqs(workspace, botAccess, ops.id)).toEqual([]);
  expect(await legacyOf(noah.id)).toEqual([]);
  expect(await legacyOf(ada.id)).toEqual([]);

  await assertVisibleParity(
    workspace,
    await viewerOf(db, noah.id, await publicTeamIds(db)),
  );
}, 120_000);

test("GET /events keeps related tasks of unjoined public teams hidden, also after a task moves to a private team", async () => {
  const workspace = await setUpWorkspace();
  const lead = await addUser(workspace, "lead");
  const noah = await addUser(workspace, "noah");
  const own = await createProject(workspace, workspace.admin, "OWN");
  await setMember(workspace, "OWN", noah.id);
  const ops = await createProject(workspace, lead.credentials, "OPS");
  const secret = await createProject(workspace, workspace.admin, "SEC");
  await joinAsOwner(workspace, ops.key);
  const blocker = await newTask(workspace, lead.credentials, {
    projectId: ops.id,
    title: "Stays in OPS",
  });
  const movedBlocker = await newTask(workspace, workspace.admin, {
    projectId: ops.id,
    title: "Moved to private team",
  });
  const waiting = await newTask(workspace, workspace.admin, {
    projectId: own.id,
    title: "Waiting task",
  });
  const waitingOnMoved = await newTask(workspace, workspace.admin, {
    projectId: own.id,
    title: "Waiting on moved task",
  });
  expect(
    (await link(workspace, workspace.admin, waiting.id, blocker.id)).status,
  ).toBe(201);
  expect(
    (await link(workspace, workspace.admin, waitingOnMoved.id, movedBlocker.id))
      .status,
  ).toBe(201);
  written(
    await patchTask(workspace, workspace.admin, blocker.id, {
      statusId: await statusIdOf(workspace, "OPS", "completed"),
    }),
  );
  written(
    await patchTask(workspace, workspace.admin, movedBlocker.id, {
      statusId: await statusIdOf(workspace, "OPS", "completed"),
    }),
  );
  written(
    await patchTask(workspace, workspace.admin, movedBlocker.id, {
      projectId: secret.id,
    }),
  );

  const blockerOf = async (access: Access, taskId: string) => {
    const res = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=task.unblocked&limit=50",
      access,
    );
    expect(res.status).toBe(200);
    const unblocked = EventsPage.parse(res.body).data.find(
      (each) => each.type === "task.unblocked" && each.taskId === taskId,
    );
    if (unblocked?.type !== "task.unblocked") {
      throw new Error("task.unblocked event missing");
    }
    return unblocked.data.blockers[0];
  };

  const noahSession: Access = { as: noah.credentials };
  const noahToken: Access = {
    as: await personalToken(workspace, noah.credentials, memberScopes),
  };
  const noahMcp: Access = { as: noah.credentials, headers: mcpHeaders };

  expect(await blockerOf(noahSession, waiting.id)).toEqual({
    id: blocker.id,
    hidden: true,
  });
  expect(await blockerOf(noahSession, waitingOnMoved.id)).toEqual({
    id: movedBlocker.id,
    hidden: true,
  });

  await setVisibility(workspace, ops.id, lead.id, "public");

  expect(await blockerOf(noahSession, waiting.id)).toEqual({
    id: blocker.id,
    hidden: true,
  });
  expect(await blockerOf(noahSession, waitingOnMoved.id)).toEqual({
    id: movedBlocker.id,
    hidden: true,
  });
  expect(await blockerOf(noahToken, waiting.id)).toEqual({
    id: blocker.id,
    hidden: true,
  });
  expect(await blockerOf(noahMcp, waiting.id)).toEqual({
    id: blocker.id,
    hidden: true,
  });
  expect(
    (
      await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${blocker.id}`,
        noahSession,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${movedBlocker.id}`,
        noahSession,
      )
    ).status,
  ).toBe(404);
}, 60_000);

test("GET /events shows a person who has not joined a public team the related tasks of that team, until they move out of it", async () => {
  const workspace = await setUpWorkspace();
  const lead = await addUser(workspace, "lead");
  const noah = await addUser(workspace, "noah");
  const as = lead.credentials;
  const ops = await createProject(workspace, as, "OPS");
  const next = await createProject(workspace, as, "NEXT");
  const secret = await createProject(workspace, as, "SEC");
  await setVisibility(workspace, ops.id, lead.id, "public");
  await setVisibility(workspace, next.id, lead.id, "public");
  const inOps = (title: string) =>
    newTask(workspace, as, { projectId: ops.id, title });
  const waiting = await inOps("Waiting");
  const blocker = await inOps("Blocker");
  expect((await link(workspace, as, waiting.id, blocker.id)).status).toBe(201);
  written(
    await patchTask(workspace, as, blocker.id, {
      statusId: await statusIdOf(workspace, "OPS", "completed"),
    }),
  );
  await commentOn(workspace, as, waiting.id, "Look at this @noah");
  const neighbours = async () => {
    const res = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=task.unblocked,comment.created&limit=50",
      { as: noah.credentials },
    );
    return EventsPage.parse(res.body).data.map((each) =>
      each.type === "task.unblocked"
        ? each.data.blockers
        : each.type === "comment.created" && each.data.context?.graph.blockers,
    );
  };
  const shown = { id: blocker.id, projectId: ops.id };
  expect(await neighbours()).toMatchObject([[shown], [shown]]);

  const hidden = { id: blocker.id, hidden: true };
  for (const { id: projectId } of [next, secret]) {
    written(await patchTask(workspace, as, blocker.id, { projectId }));
    expect(await neighbours()).toEqual([[hidden], [hidden]]);
  }
}, 60_000);

test("GET /connection-events shows a non-owner admin tasks of a public team and hides them once private", async () => {
  const workspace = await setUpWorkspace();
  const lead = await addUser(workspace, "lead");
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const ops = await createProject(workspace, lead.credentials, "OPS");
  const leadOauth = await oauthToken(workspace, lead.id);
  const created = await send(workspace.app, "POST", "/api/v1/tasks", {
    as: leadOauth,
    mcpEndpoint: "/mcp",
    body: { projectId: ops.id, title: "Via app" },
  });
  expect(created.status).toBe(201);
  const taskId = (created.body as { task: { id: string } }).task.id;

  const listAsAda = async () => {
    const res = await send(
      workspace.app,
      "GET",
      `/api/v1/connection-events?taskId=${taskId}`,
      { as: ada.credentials },
    );
    expect(res.status, res.text).toBe(200);
    return page(ConnectionEvent).parse(res.body).data;
  };

  expect(await listAsAda()).toEqual([]);
  await setVisibility(workspace, ops.id, lead.id, "public");
  expect((await listAsAda()).length).toBeGreaterThan(0);
  await setVisibility(workspace, ops.id, lead.id, "private");
  expect(await listAsAda()).toEqual([]);
}, 60_000);

test("a public team subscribes and notifies an unjoined person, never an agent, and stops showing notifications and subscriptions when private", async () => {
  const workspace = await setUpWorkspace();
  const lead = await addUser(workspace, "lead");
  const noah = await addUser(workspace, "noah");
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const bot = await addAgent(workspace, "bot");
  const ops = await createProject(workspace, lead.credentials, "OPS");
  const task = await newTask(workspace, lead.credentials, {
    projectId: ops.id,
    title: "Public inbox task",
  });

  await commentOn(
    workspace,
    lead.credentials,
    task.id,
    "Mention while private @noah @bot",
  );
  await fanOut(database(workspace.pool));
  expect(await inboxOf(workspace, noah.credentials)).toEqual([]);
  const subsPrivate = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${task.id}/subscribers`,
    { as: lead.credentials },
  );
  expect(
    page(ActorSummary)
      .parse(subsPrivate.body)
      .data.map(({ handle }) => handle),
  ).toEqual(["lead"]);

  await setVisibility(workspace, ops.id, lead.id, "public");
  await commentOn(
    workspace,
    lead.credentials,
    task.id,
    "Mention while public @noah @bot",
  );
  await fanOut(database(workspace.pool));

  const subsPublic = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${task.id}/subscribers`,
    { as: noah.credentials },
  );
  expect(subsPublic.status).toBe(200);
  expect(
    page(ActorSummary)
      .parse(subsPublic.body)
      .data.map(({ handle }) => handle)
      .sort(),
  ).toEqual(["lead", "noah"]);

  const noahToken = await personalToken(
    workspace,
    noah.credentials,
    memberScopes,
  );
  const botToken = await agentToken(workspace, bot);
  expect(
    (
      await send(workspace.app, "GET", `/api/v1/tasks/${task.id}/subscribers`, {
        as: noahToken,
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await send(workspace.app, "GET", `/api/v1/tasks/${task.id}/subscribers`, {
        as: noah.credentials,
        headers: mcpHeaders,
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await send(workspace.app, "GET", `/api/v1/tasks/${task.id}/subscribers`, {
        as: botToken,
      })
    ).status,
  ).toBe(404);

  const inbox = await inboxOf(workspace, noah.credentials);
  expect(inbox).toHaveLength(1);
  const [notice] = inbox;
  if (!notice) throw new Error("Expected notification");
  expect(notice.task.id).toBe(task.id);

  const viaToken = await send(workspace.app, "GET", "/api/v1/notifications", {
    as: noahToken,
  });
  expect(page(Notification).parse(viaToken.body).data).toEqual([]);
  const viaMcp = await send(workspace.app, "GET", "/api/v1/notifications", {
    as: noah.credentials,
    headers: mcpHeaders,
  });
  expect(page(Notification).parse(viaMcp.body).data).toEqual([]);
  expect(
    (
      await send(workspace.app, "PATCH", `/api/v1/notifications/${notice.id}`, {
        as: noahToken,
        body: { read: true },
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await send(workspace.app, "GET", "/api/v1/notifications", {
        as: botToken,
      })
    ).status,
  ).toBe(403);

  const marked = await send(
    workspace.app,
    "PATCH",
    `/api/v1/notifications/${notice.id}`,
    { as: noah.credentials, body: { read: true } },
  );
  expect(marked.status).toBe(200);
  expect(Notification.parse(marked.body).readAt).not.toBeNull();
  const unmarked = await send(
    workspace.app,
    "PATCH",
    `/api/v1/notifications/${notice.id}`,
    { as: noah.credentials, body: { read: false } },
  );
  expect(unmarked.status).toBe(200);
  expect(Notification.parse(unmarked.body).readAt).toBeNull();
  expect(
    (
      await send(workspace.app, "POST", "/api/v1/notifications/read-all", {
        as: noah.credentials,
        body: { upToId: notice.id },
      })
    ).status,
  ).toBe(204);
  const [readByAll] = await inboxOf(workspace, noah.credentials);
  expect(readByAll?.readAt).not.toBeNull();
  expect(
    (
      await send(workspace.app, "POST", "/api/v1/notifications/archive-read", {
        as: noah.credentials,
        body: { upToId: notice.id },
      })
    ).status,
  ).toBe(204);
  expect(await inboxOf(workspace, noah.credentials)).toEqual([]);

  await commentOn(
    workspace,
    lead.credentials,
    task.id,
    "Second mention @noah while public",
  );
  await fanOut(database(workspace.pool));
  const [notice2] = await inboxOf(workspace, noah.credentials);
  if (!notice2) throw new Error("Expected second notification");
  expect(
    (
      await send(
        workspace.app,
        "POST",
        `/api/v1/notifications/${notice2.id}/archive`,
        { as: noah.credentials },
      )
    ).status,
  ).toBe(204);
  expect(await inboxOf(workspace, noah.credentials)).toEqual([]);

  await commentOn(
    workspace,
    lead.credentials,
    task.id,
    "Third mention @noah while public",
  );
  await fanOut(database(workspace.pool));
  const [notice3] = await inboxOf(workspace, noah.credentials);
  if (!notice3) throw new Error("Expected third notification");

  await commentOn(
    workspace,
    lead.credentials,
    task.id,
    "Mention admin @ada while public",
  );
  await fanOut(database(workspace.pool));
  const adaToken = await personalToken(workspace, ada.credentials, adminScopes);
  const adaInbox = await send(workspace.app, "GET", "/api/v1/notifications", {
    as: adaToken,
  });
  expect(page(Notification).parse(adaInbox.body).data).toHaveLength(1);

  await setVisibility(workspace, ops.id, lead.id, "private");
  expect(await inboxOf(workspace, noah.credentials)).toEqual([]);
  expect(
    (
      await send(
        workspace.app,
        "PATCH",
        `/api/v1/notifications/${notice3.id}`,
        {
          as: noah.credentials,
          body: { read: false },
        },
      )
    ).status,
  ).toBe(404);
  const subsAfterPrivate = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${task.id}/subscribers`,
    { as: lead.credentials },
  );
  expect(
    page(ActorSummary)
      .parse(subsAfterPrivate.body)
      .data.map(({ handle }) => handle),
  ).toEqual(["lead"]);
}, 60_000);

test("email, push and personal chat deliver for a public team and stop at the pre-send check once private", async () => {
  const workspace = await pushWorkspace();
  const lead = await pushPerson(workspace, "lead");
  const noah = await pushPerson(workspace, "noah");
  const ops = await createProject(workspace, lead.credentials, "OPS");
  const task1 = await newTask(workspace, lead.credentials, {
    projectId: ops.id,
    title: "Delivered while public",
  });
  const task2 = await newTask(workspace, lead.credentials, {
    projectId: ops.id,
    title: "Stopped once private",
  });

  const laptop = deviceOf(workspace.pushService, "laptop");
  await subscribe(workspace, noah.credentials, laptop);
  const chatReceiver = await startReceiver(undefined, () => ({
    status: 200,
    body: "ok",
  }));
  const chatAdded = await send(
    workspace.app,
    "POST",
    "/api/v1/me/chat-integrations",
    {
      as: noah.credentials,
      body: { target: "slack", url: chatReceiver.url, mentions: true },
    },
  );
  expect(chatAdded.status).toBe(201);
  const smtp = await smtpSink();
  const deps = { ...dispatcherFor(workspace), email: smtp.delivery };
  const db = database(workspace.pool);

  await setVisibility(workspace, ops.id, lead.id, "public");
  await commentOn(
    workspace,
    lead.credentials,
    task1.id,
    "Hey @noah check this",
  );
  await dispatchOnce(deps);

  expect(smtp.received).toHaveLength(1);
  expect(smtp.received[0]?.body).toContain("Delivered while public");
  expect(chatReceiver.received).toHaveLength(1);
  expect(chatReceiver.received[0]?.body).toContain("Delivered while public");
  const pushes = workspace.pushService.received;
  expect(pushes).toHaveLength(1);
  const push1 = pushes[0];
  if (!push1) throw new Error("Push missing");
  expect(
    PushPayload.parse(
      JSON.parse(laptop.browser.decrypt(push1.bytes).toString("utf8")),
    ).title,
  ).toContain("Delivered while public");

  await commentOn(
    workspace,
    lead.credentials,
    task2.id,
    "Hey @noah before going private",
  );
  await fanOut(db);
  await queueEmailDigests(db, smtp.delivery);
  await setVisibility(workspace, ops.id, lead.id, "private");
  await sendDue(deps);

  expect(smtp.received).toHaveLength(1);
  expect(chatReceiver.received).toHaveLength(1);
  expect(workspace.pushService.received).toHaveLength(1);

  const dropped = await workspace.pool.query<{
    email_err: string | null;
    push_err: string | null;
    chat_err: string | null;
  }>(`
    SELECT
      (SELECT last_error FROM notification_email ORDER BY id DESC LIMIT 1) AS email_err,
      (SELECT last_error FROM push_delivery ORDER BY event_seq DESC LIMIT 1) AS push_err,
      (SELECT last_error FROM chat_delivery ORDER BY event_seq DESC LIMIT 1) AS chat_err
  `);
  expect(dropped.rows[0]).toEqual({
    email_err: "nothing-to-send",
    push_err: "task-not-visible",
    chat_err: "not-visible",
  });
}, 60_000);

test("visibleCondition returns no events for an inactive viewer, including an inactive owner", async () => {
  const workspace = await setUpWorkspace();
  const lead = await addUser(workspace, "lead");
  const noah = await addUser(workspace, "noah");
  const ops = await createProject(workspace, lead.credentials, "OPS");
  await setVisibility(workspace, ops.id, lead.id, "public");
  await newTask(workspace, lead.credentials, {
    projectId: ops.id,
    title: "Visible while active",
  });
  const rootId = await adminId(workspace);
  await workspace.pool.query(
    "UPDATE actor SET deactivated_at = now() WHERE id IN ($1, $2)",
    [rootId, noah.id],
  );
  const db = database(workspace.pool);
  const publicTeams = await publicTeamIds(db);
  for (const viewer of [
    await viewerOf(db, rootId),
    await viewerOf(db, noah.id, publicTeams),
  ]) {
    expect(viewer.active).toBe(false);
    expect(await assertVisibleParity(workspace, viewer)).toEqual([]);
  }
}, 60_000);

test("shownNotifications omits comment bodies whose task the reader cannot read, keeps empty excerpts for missing comments, and names no mention in a private or deleted one", async () => {
  const workspace = await setUpWorkspace();
  const lead = await addUser(workspace, "lead");
  const noah = await addUser(workspace, "noah");
  const own = await createProject(workspace, workspace.admin, "OWN");
  await setMember(workspace, "OWN", noah.id);
  const ops = await createProject(workspace, lead.credentials, "OPS");
  const ownTask = await newTask(workspace, workspace.admin, {
    projectId: own.id,
    title: "Readable task",
  });
  const privateTask = await newTask(workspace, lead.credentials, {
    projectId: ops.id,
    title: "Private task",
  });
  const readableComment = await commentOn(
    workspace,
    workspace.admin,
    ownTask.id,
    "Visible comment body",
  );
  const privateComment = await commentOn(
    workspace,
    lead.credentials,
    privateTask.id,
    "Private comment body",
  );
  const deletedComment = await commentOn(
    workspace,
    workspace.admin,
    ownTask.id,
    "Deleted comment body",
  );
  await act(
    workspace,
    workspace.admin,
    "DELETE",
    `/api/v1/comments/${deletedComment.id}`,
  );
  const db = database(workspace.pool);
  const noahUser = await findUser(db, noah.id);
  if (!noahUser) throw new Error("User missing");
  const reader = {
    actor: noahUser,
    owner: false,
    authority: "full" as const,
  };
  const at = new Date();
  const row = (commentId: typeof privateComment.id) => ({
    id: NotificationId.parse(randomUUID()),
    type: "taskNewComment" as const,
    inbox_tab: "other" as const,
    task_id: ownTask.id,
    comment_id: commentId,
    actor_id: ActorId.parse(lead.id),
    created_at: new Date(),
    archived_at: null,
    emailed_at: null,
    unread: true,
    unread_mention: true,
    mention_comment_id: null,
    preview_comment_id: commentId,
    holder_mention_id: commentId,
    holder_mention_at: at,
    last_read_at: null,
    wakes_at: null,
  });
  const groups = await shownNotifications(
    db,
    [row(privateComment.id), row(readableComment.id), row(deletedComment.id)],
    reader,
  );
  expect(groups.map(({ shown }) => shown?.holderMention)).toEqual([
    null,
    {
      commentId: readableComment.id,
      at: at.toISOString(),
      text: "Visible comment body",
    },
    null,
  ]);
  expect(groups.map(({ shown }) => shown?.mentionPreview)).toEqual([
    undefined,
    {
      actor: expect.objectContaining({ kind: "human", handle: "root" }),
      commentId: readableComment.id,
      text: "Visible comment body",
    },
    undefined,
  ]);
  expect(groups[0]?.shown?.comment).toEqual({
    id: privateComment.id,
    excerpt: "",
    text: "",
  });
  expect(groups[1]?.shown?.comment).toEqual({
    id: readableComment.id,
    excerpt: "Visible comment body",
    text: "Visible comment body",
  });
}, 60_000);

test("readingSubscribersAfter returns no rows when the reader cannot read the task", async () => {
  const workspace = await setUpWorkspace();
  const lead = await addUser(workspace, "lead");
  const noah = await addUser(workspace, "noah");
  const ops = await createProject(workspace, lead.credentials, "OPS");
  const privateTask = await newTask(workspace, lead.credentials, {
    projectId: ops.id,
    title: "Subscribed private task",
  });
  const db = database(workspace.pool);
  const noahUser = await findUser(db, noah.id);
  if (!noahUser) throw new Error("User missing");
  const reader = {
    actor: noahUser,
    owner: false,
    authority: "full" as const,
    visits: false,
  };
  expect(
    await readingSubscribersAfter(db, reader, privateTask.id, null, 50),
  ).toEqual([]);
  await setVisibility(workspace, ops.id, lead.id, "public");
  const open = await readingSubscribersAfter(
    db,
    { ...reader, visits: true },
    privateTask.id,
    null,
    50,
  );
  expect(open.map(({ handle }) => handle)).toEqual(["lead"]);
}, 60_000);

test("an admin sees unjoined public team events and inbox items and none from an unjoined private team", async () => {
  const workspace = await setUpWorkspace();
  const lead = await addUser(workspace, "lead");
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const priv = await createProject(workspace, lead.credentials, "PRV");
  const pub = await createProject(workspace, lead.credentials, "PUB");
  const privTask = await newTask(workspace, lead.credentials, {
    projectId: priv.id,
    title: "Private admin task",
  });
  await commentOn(
    workspace,
    lead.credentials,
    privTask.id,
    "Private mention @ada",
  );
  await setVisibility(workspace, pub.id, lead.id, "public");
  const pubTask = await newTask(workspace, lead.credentials, {
    projectId: pub.id,
    title: "Public admin task",
  });
  await commentOn(
    workspace,
    lead.credentials,
    pubTask.id,
    "Public mention @ada",
  );
  await fanOut(database(workspace.pool));

  const adaSession: Access = { as: ada.credentials };
  const adaAdminToken: Access = {
    as: await personalToken(workspace, ada.credentials, adminScopes),
  };
  const adaMemberToken: Access = {
    as: await personalToken(workspace, ada.credentials, memberScopes),
  };
  const adaMcp: Access = { as: ada.credentials, headers: mcpHeaders };

  for (const access of [adaSession, adaAdminToken]) {
    expect(await teamEventSeqs(workspace, access, priv.id)).toEqual([]);
    expect(
      (await teamEventSeqs(workspace, access, pub.id)).length,
    ).toBeGreaterThan(0);
    const inboxRes = await send(
      workspace.app,
      "GET",
      "/api/v1/notifications",
      access,
    );
    expect(inboxRes.status).toBe(200);
    expect(
      page(Notification)
        .parse(inboxRes.body)
        .data.map(({ task }) => task.id),
    ).toEqual([pubTask.id]);
  }

  for (const access of [adaMemberToken, adaMcp]) {
    expect(await teamEventSeqs(workspace, access, priv.id)).toEqual([]);
    expect(await teamEventSeqs(workspace, access, pub.id)).toEqual([]);
    const inboxRes = await send(
      workspace.app,
      "GET",
      "/api/v1/notifications",
      access,
    );
    expect(inboxRes.status).toBe(200);
    expect(page(Notification).parse(inboxRes.body).data).toEqual([]);
  }

  expect(
    (await teamEventSeqs(workspace, { as: workspace.admin }, priv.id)).length,
  ).toBe(0);
  expect(
    (await teamEventSeqs(workspace, { as: workspace.admin }, pub.id)).length,
  ).toBeGreaterThan(0);
}, 60_000);
