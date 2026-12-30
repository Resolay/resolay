import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ChatIntegration, type ChatTarget, Project } from "@resolay/schema";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  chatMaxAttempts,
  chatRetryDelaysSeconds,
  dispatchOnce,
  fanOut,
  type InFlight,
  maxInFlightPerReceiver,
  pruneExpired,
  sendDue,
  startDue,
} from "../src/events/dispatcher.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import { readResponseBytes } from "../src/events/http-post.ts";
import { open } from "../src/secret-box.ts";
import {
  appFor,
  type Credentials,
  dispatcherFor,
  secretKey,
  send,
} from "./client.ts";
import { closePool } from "./database.ts";
import {
  expectExpiredClaimIgnored,
  expectLeaseExpiresWhileBlocked,
  expectLostClaimBeforeSend,
  expectLostClaimDuringSend,
  expectNoRequestAfterReceiverChange,
  expectReceiverLockedFirst,
  expectRefusedSendsExhaustRetries,
  expectStalledWorkerLeavesLaterDeliveryIntact,
} from "./delivery-claims.ts";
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
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { type Receiver, type Reply, startReceiver } from "./receiver.ts";
import {
  link,
  newTask,
  patchTask,
  person,
  projectWithStatuses,
  refused,
  type TestProject,
  textChanges,
  writeText,
  written,
} from "./task-fixtures.ts";

const slackAccepted: Reply = { status: 200, body: "ok" };

const discordUnknownWebhook: Reply = {
  status: 404,
  body: JSON.stringify({ code: 10015, message: "Unknown Webhook" }),
};

const slackSays = (text: string, status = 200): Reply => ({
  status,
  body: text,
});

const discordRateLimitedInBody = (seconds: number): Reply => ({
  status: 429,
  body: JSON.stringify({ retry_after: seconds }),
});

const rateLimitedByHeader = (seconds: number): Reply => ({
  status: 429,
  body: "rate_limited",
  headers: { "retry-after": String(seconds) },
});

const serviceBroken: Reply = { status: 500 };

async function connectProjectChannel(
  workspace: Workspace,
  key: string,
  url: string,
  options: { target?: ChatTarget; types?: string[]; as?: Credentials } = {},
): Promise<ChatIntegration> {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/projects/${key}/chat-integrations`,
    {
      as: options.as ?? workspace.admin,
      body: {
        target: options.target ?? "discord",
        url,
        ...(options.types === undefined ? {} : { types: options.types }),
      },
    },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return ChatIntegration.parse(sent.body);
}

async function connectMyChannel(
  workspace: Workspace,
  as: Credentials,
  url: string,
  options: { mentions?: boolean; target?: ChatTarget } = {},
): Promise<ChatIntegration> {
  const sent = await send(
    workspace.app,
    "POST",
    "/api/v1/me/chat-integrations",
    {
      as,
      body: {
        target: options.target ?? "discord",
        url,
        mentions: options.mentions ?? false,
      },
    },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return ChatIntegration.parse(sent.body);
}

async function listedProjectChannels(
  workspace: Workspace,
  key: string,
  as: Credentials = workspace.admin,
): Promise<ChatIntegration[]> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/projects/${key}/chat-integrations`,
    { as },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return (sent.body as { data: unknown[] }).data.map((row) =>
    ChatIntegration.parse(row),
  );
}

async function reasonOf(
  workspace: Workspace,
  key: string,
  id: string,
): Promise<string | null> {
  const listed = await listedProjectChannels(workspace, key);
  const found = listed.find((integration) => integration.id === id);
  if (!found) throw new Error(`${id} is gone`);
  return found.disabledReason;
}

function patchChannel(
  workspace: Workspace,
  id: string,
  body: Record<string, unknown>,
  as: Credentials = workspace.admin,
) {
  return send(workspace.app, "PATCH", `/api/v1/chat-integrations/${id}`, {
    as,
    body,
  });
}

type DeliveryRow = {
  state: string;
  attempt: number;
  lastStatus: number | null;
  lastError: string | null;
  waitsSeconds: number;
};

const deliveryColumns = `state, attempt, last_status AS "lastStatus", last_error AS "lastError",
  extract(epoch FROM (next_attempt_at - now()))::int AS "waitsSeconds"`;

async function deliveriesOf(
  workspace: Workspace,
  id: string,
): Promise<DeliveryRow[]> {
  const { rows } = await workspace.pool.query<DeliveryRow>(
    `SELECT ${deliveryColumns}
     FROM chat_delivery WHERE integration_id = $1 ORDER BY event_seq`,
    [id],
  );
  return rows;
}

async function pingsOf(
  workspace: Workspace,
  id: string,
): Promise<DeliveryRow[]> {
  const { rows } = await workspace.pool.query<DeliveryRow>(
    `SELECT ${deliveryColumns} FROM chat_ping WHERE integration_id = $1 ORDER BY id`,
    [id],
  );
  return rows;
}

async function makeDue(workspace: Workspace): Promise<void> {
  for (const queue of ["chat_delivery", "chat_ping"]) {
    await workspace.pool.query(
      `UPDATE ${queue} SET next_attempt_at = now() WHERE state = 'pending'`,
    );
  }
}

function ping(
  workspace: Workspace,
  id: string,
  as: Credentials = workspace.admin,
) {
  return send(workspace.app, "POST", `/api/v1/chat-integrations/${id}/ping`, {
    as,
  });
}

function withOwnClock(workspace: Workspace) {
  let at = Date.now();
  return {
    app: appFor(workspace, { now: () => new Date(at) }),
    advance: (ms: number) => {
      at += ms;
    },
  };
}

const connectedLine = "Resolay is connected to this channel.";

function posted(receiver: Receiver): Record<string, unknown>[] {
  return receiver.received.map(
    ({ body }) => JSON.parse(body) as Record<string, unknown>,
  );
}

function spoken(receiver: Receiver): string[] {
  return posted(receiver)
    .map((message) => {
      const { content, text } = message as { content?: string; text?: string };
      return content ?? text ?? "";
    })
    .map((line) => line.replaceAll(/\[([^\]]+)\]\([^)]+\)/g, "$1"))
    .toSorted();
}

function excerpts(receiver: Receiver): (string | undefined)[] {
  return posted(receiver).map(
    ({ embeds }) => (embeds as { description?: string }[])[0]?.description,
  );
}

async function comment(
  workspace: Workspace,
  as: Credentials,
  ref: string,
  body: string,
): Promise<void> {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/tasks/${ref}/comments`,
    { as, body: { body } },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
}

type Team = {
  workspace: Workspace;
  project: TestProject;
  ada: { credentials: Credentials; id: string };
  mia: { credentials: Credentials; id: string };
};

async function teamWithProject(): Promise<Team> {
  const workspace = await setUpWorkspace();
  const ada = await person(workspace, "ada");
  const project = await projectWithStatuses(workspace, ada.credentials, "ENG");
  const mia = await person(workspace, "mia");
  await setMember(workspace, "ENG", mia.id, "member", ada.credentials);
  await joinAsOwner(workspace, "ENG");
  return { workspace, project, ada, mia };
}

describe("managing chat integrations", () => {
  test("a chat integration answers with the URL's host and last four characters, and stores the URL encrypted", async () => {
    const workspace = await setUpWorkspace();
    await createProject(workspace, workspace.admin, "ENG");
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    const { host, pathname } = new URL(receiver.url);
    expect(channel.url).toBe(`${host}…${receiver.url.slice(-4)}`);
    expect(
      JSON.stringify(await listedProjectChannels(workspace, "ENG")),
    ).not.toContain(pathname);
    const { rows } = await workspace.pool.query<{ url: Buffer }>(
      "SELECT url FROM chat_integration WHERE id = $1",
      [channel.id],
    );
    const sealed = rows[0]?.url as Buffer;
    expect(sealed.toString("utf8")).not.toContain(pathname);
    expect(open(secretKey, sealed)).toBe(receiver.url);
  });

  test("saving a private or plain-http URL is refused unless RESOLAY_EGRESS_ALLOW lists it", async () => {
    const workspace = await setUpWorkspace();
    await createProject(workspace, workspace.admin, "ENG");
    const receiver = await startReceiver();
    const strict = appFor(workspace, {
      egressAllow: parseEgressAllow(undefined),
    });
    refused(
      await send(strict, "POST", "/api/v1/projects/ENG/chat-integrations", {
        as: workspace.admin,
        body: { target: "slack", url: receiver.url },
      }),
      "egress-blocked",
    );
    refused(
      await send(
        workspace.app,
        "POST",
        "/api/v1/projects/ENG/chat-integrations",
        {
          as: workspace.admin,
          body: { target: "discord", url: "http://chat.example.test/hook" },
        },
      ),
      "egress-blocked",
    );
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    refused(
      await send(strict, "PATCH", `/api/v1/chat-integrations/${channel.id}`, {
        as: workspace.admin,
        body: { url: receiver.url },
      }),
      "egress-blocked",
    );
    for (const url of [
      "https://0177.0.0.1/hook",
      "https://2130706433/hook",
      "https://0x7f000001/hook",
      "https://127.1/hook",
      "https://[::7f00:1]/hook",
      "https://[64:ff9b::7f00:1]/hook",
    ]) {
      refused(
        await send(strict, "POST", "/api/v1/projects/ENG/chat-integrations", {
          as: workspace.admin,
          body: { target: "discord", url },
        }),
        "egress-blocked",
      );
    }
  });

  test("a project channel is managed by project admins and workspace admins, and a plain member is refused", async () => {
    const { workspace, ada, mia } = await teamWithProject();
    const receiver = await startReceiver();
    refused(
      await send(
        workspace.app,
        "POST",
        "/api/v1/projects/ENG/chat-integrations",
        {
          as: mia.credentials,
          body: { target: "discord", url: receiver.url },
        },
      ),
      "forbidden",
    );
    refused(
      await send(
        workspace.app,
        "GET",
        "/api/v1/projects/ENG/chat-integrations",
        {
          as: mia.credentials,
        },
      ),
      "forbidden",
    );
    const noa = await person(workspace, "noa");
    refused(
      await send(
        workspace.app,
        "POST",
        "/api/v1/projects/ENG/chat-integrations",
        {
          as: noa.credentials,
          body: { target: "discord", url: receiver.url },
        },
      ),
      "not-found",
    );
    const byProjectAdmin = await connectProjectChannel(
      workspace,
      "ENG",
      receiver.url,
      { as: ada.credentials },
    );
    const byWorkspaceAdmin = await connectProjectChannel(
      workspace,
      "ENG",
      receiver.url,
    );
    expect(
      (await listedProjectChannels(workspace, "ENG")).map(({ id }) => id),
    ).toEqual([byProjectAdmin.id, byWorkspaceAdmin.id].toSorted());
  });

  test("a personal channel is for people, so an agent is refused with humans-only", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const buildBot = await addAgent(workspace, "build-bot");
    const asAgent = await agentToken(workspace, buildBot);
    refused(
      await send(workspace.app, "POST", "/api/v1/me/chat-integrations", {
        as: asAgent,
        body: { target: "slack", url: receiver.url, mentions: true },
      }),
      "humans-only",
    );
    refused(
      await send(workspace.app, "GET", "/api/v1/me/chat-integrations", {
        as: asAgent,
      }),
      "humans-only",
    );
  });

  test("another person's personal channel answers not-found, and its owner may pause it", async () => {
    const { workspace, ada, mia } = await teamWithProject();
    const receiver = await startReceiver();
    const mine = await connectMyChannel(
      workspace,
      ada.credentials,
      receiver.url,
    );
    refused(
      await patchChannel(
        workspace,
        mine.id,
        { disabledReason: "paused" },
        mia.credentials,
      ),
      "not-found",
    );
    refused(
      await send(
        workspace.app,
        "DELETE",
        `/api/v1/chat-integrations/${mine.id}`,
        {
          as: mia.credentials,
        },
      ),
      "not-found",
    );
    const paused = await patchChannel(
      workspace,
      mine.id,
      { disabledReason: "paused" },
      ada.credentials,
    );
    expect(paused.status).toBe(200);
    expect(ChatIntegration.parse(paused.body).disabledReason).toBe("paused");
  });

  test("an empty PATCH answers the integration unchanged", async () => {
    const { workspace, project } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    const sent = await patchChannel(workspace, channel.id, {});
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({
      ...channel,
      scope: { ...channel.scope, teamId: project.id },
    });
  });

  test("types belong to a project channel and mentions to a personal one", async () => {
    const { workspace, ada } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    const mine = await connectMyChannel(
      workspace,
      ada.credentials,
      receiver.url,
    );
    refused(
      await patchChannel(workspace, channel.id, { mentions: true }),
      "validation",
    );
    refused(
      await patchChannel(
        workspace,
        mine.id,
        { types: ["task.created"] },
        ada.credentials,
      ),
      "validation",
    );
  });
});

describe("what a project channel posts", () => {
  test("a project channel posts the default set: created, assigned, delegated, unblocked, children_resolved, completed, and canceled", async () => {
    const { workspace, project, ada, mia } = await teamWithProject();
    const receiver = await startReceiver();
    await connectProjectChannel(workspace, "ENG", receiver.url);
    const exporter = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
      assigneeId: ada.id,
    });
    written(
      await patchTask(workspace, ada.credentials, exporter.id, {
        delegateId: mia.id,
        handoffNote: "Over to you.",
      }),
    );
    const changelog = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Update the changelog",
    });
    expect(
      (await link(workspace, ada.credentials, exporter.id, changelog.id))
        .status,
    ).toBe(201);
    written(
      await patchTask(workspace, ada.credentials, changelog.id, {
        statusId: project.statuses.done,
      }),
    );
    const docs = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Check the docs",
      parentId: exporter.id,
    });
    written(
      await patchTask(workspace, ada.credentials, docs.id, {
        statusId: project.statuses.canceled,
      }),
    );
    written(
      await patchTask(workspace, ada.credentials, exporter.id, { priority: 2 }),
    );
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toEqual(
      [
        "ada created ENG-1 Add CSV export",
        "ada assigned ENG-1 Add CSV export to ada",
        "ada delegated ENG-1 Add CSV export to mia",
        "ada created ENG-2 Update the changelog",
        "ada completed ENG-2 Update the changelog",
        "ENG-1 Add CSV export is unblocked",
        "ada created ENG-3 Check the docs",
        "ada canceled ENG-3 Check the docs",
        "All sub-tasks of ENG-1 Add CSV export are resolved",
      ].toSorted(),
    );
  });

  test("the posted message links the task identifier to the public URL, for Discord and for Slack", async () => {
    const { workspace, project, ada } = await teamWithProject();
    const discord = await startReceiver();
    const slack = await startReceiver();
    slack.respondWith([slackAccepted]);
    await connectProjectChannel(workspace, "ENG", discord.url);
    await connectProjectChannel(workspace, "ENG", slack.url, {
      target: "slack",
    });
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
    });
    await dispatchOnce(dispatcherFor(workspace));
    expect(posted(discord)[0]).toMatchObject({
      content:
        "ada created [ENG-1](https://resolay.test/tasks/ENG-1) Add CSV export",
      embeds: [{ url: "https://resolay.test/tasks/ENG-1" }],
      allowed_mentions: { parse: [] },
    });
    expect(posted(slack)[0]).toMatchObject({
      text: "ada created ENG-1 Add CSV export",
      blocks: [
        {
          text: {
            text: "ada created <https://resolay.test/tasks/ENG-1|ENG-1> Add CSV export",
          },
        },
      ],
    });
  });

  test("a posted message names the task by the title it carries when the message is sent", async () => {
    const { workspace, project, ada } = await teamWithProject();
    const receiver = await startReceiver();
    await connectProjectChannel(workspace, "ENG", receiver.url);
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
    });
    written(
      await patchTask(workspace, ada.credentials, task.id, {
        title: "Add CSV and JSON export",
      }),
    );
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toEqual([
      "ada created ENG-1 Add CSV and JSON export",
    ]);
  });

  test("a task move and a label change post nothing to a default-set channel", async () => {
    const { workspace, project, ada } = await teamWithProject();
    const engineering = await startReceiver();
    const operations = await startReceiver();
    const other = await projectWithStatuses(workspace, ada.credentials, "OPS");
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
    });
    const sent = await send(workspace.app, "POST", "/api/v1/labels", {
      as: ada.credentials,
      body: { name: "export", color: "#f2994a", projectId: project.id },
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const label = (sent.body as { id: string }).id;
    await connectProjectChannel(workspace, "ENG", engineering.url);
    await joinAsOwner(workspace, other.key);
    await connectProjectChannel(workspace, "OPS", operations.url);
    written(
      await patchTask(workspace, ada.credentials, task.id, {
        labelIds: [label],
      }),
    );
    written(
      await patchTask(workspace, ada.credentials, task.id, {
        projectId: other.id,
      }),
    );
    await dispatchOnce(dispatcherFor(workspace));
    expect([engineering.received, operations.received]).toEqual([[], []]);
  });

  test("a task moved before the send is named as the event carried it, never by its identifier or title in the new project", async () => {
    const { workspace, project, ada, mia } = await teamWithProject();
    const channel = await startReceiver();
    const personal = await startReceiver();
    const other = await projectWithStatuses(workspace, ada.credentials, "OPS");
    await connectProjectChannel(workspace, "ENG", channel.url);
    await connectMyChannel(workspace, mia.credentials, personal.url);
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
      assigneeId: mia.id,
    });
    written(
      await patchTask(workspace, ada.credentials, task.id, {
        projectId: other.id,
      }),
    );
    written(
      await patchTask(workspace, ada.credentials, task.id, {
        title: "Plan the reorg",
      }),
    );
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(channel)).toEqual([
      "ada assigned ENG-1 Add CSV export to mia",
      "ada created ENG-1 Add CSV export",
    ]);
    expect(spoken(personal)).toEqual([
      "ada assigned ENG-1 Add CSV export to mia",
    ]);
    const bodies = [...channel.received, ...personal.received].map(
      ({ body }) => body,
    );
    expect(bodies.filter((body) => /OPS|reorg/.test(body))).toEqual([]);
  });

  test.each([
    ["with its note while nobody changed it", undefined, "At first this"],
    ["without its note once it was edited", "Now this", undefined],
    ["without its note once it was deleted", null, undefined],
  ])(
    "an assignment of a task moved before the send is posted %s",
    async (_, changed, shown) => {
      const { workspace, project, ada, mia } = await teamWithProject();
      const channel = await startReceiver();
      const personal = await startReceiver();
      const other = await projectWithStatuses(
        workspace,
        ada.credentials,
        "OPS",
      );
      await connectProjectChannel(workspace, "ENG", channel.url, {
        types: ["task.assigned"],
      });
      await connectMyChannel(workspace, mia.credentials, personal.url);
      const task = await newTask(workspace, ada.credentials, {
        projectId: project.id,
        title: "Export",
      });
      const changeText = await writeText(
        workspace,
        ada.credentials,
        task,
        mia.id,
        "assigneeId",
        "At first this",
      );
      written(
        await patchTask(workspace, ada.credentials, task.id, {
          projectId: other.id,
        }),
      );
      if (changed !== undefined) await changeText(changed);
      await dispatchOnce(dispatcherFor(workspace));
      for (const receiver of [channel, personal]) {
        expect(spoken(receiver)).toEqual(["ada assigned ENG-1 Export to mia"]);
        expect(excerpts(receiver)).toEqual([shown]);
      }
    },
  );

  test("an event about a task moved before the send that carries no snapshot of it is dropped", async () => {
    const { workspace, project, ada } = await teamWithProject();
    const receiver = await startReceiver();
    const other = await projectWithStatuses(workspace, ada.credentials, "OPS");
    const channel = await connectProjectChannel(
      workspace,
      "ENG",
      receiver.url,
      { types: ["comment.created"] },
    );
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
    });
    await comment(
      workspace,
      ada.credentials,
      task.id,
      "The format is settled.",
    );
    written(
      await patchTask(workspace, ada.credentials, task.id, {
        projectId: other.id,
      }),
    );
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toEqual([]);
    expect(await deliveriesOf(workspace, channel.id)).toMatchObject([
      { state: "dead", lastError: "event-not-postable" },
    ]);
  });

  test("a project channel that chose comment.created posts ordinary comments, not progress notes or hand-off notes", async () => {
    const { workspace, project, ada, mia } = await teamWithProject();
    const receiver = await startReceiver();
    const buildBot = await addAgent(workspace, "build-bot");
    await setMember(workspace, "ENG", buildBot.id);
    const asAgent = await agentToken(workspace, buildBot);
    await connectProjectChannel(workspace, "ENG", receiver.url, {
      types: ["comment.created"],
    });
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
    });
    await comment(
      workspace,
      ada.credentials,
      task.id,
      "The format is settled.",
    );
    const progress = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${task.id}/comments`,
      { as: asAgent, body: { type: "agent_progress", body: "Reading it." } },
    );
    expect(progress.status, JSON.stringify(progress.body)).toBe(201);
    written(
      await patchTask(workspace, ada.credentials, task.id, {
        delegateId: mia.id,
        handoffNote: "Over to you.",
      }),
    );
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toEqual(["ada commented on ENG-1 Add CSV export"]);
  });

  test("a project channel with chosen types posts only those", async () => {
    const { workspace, project, ada } = await teamWithProject();
    const receiver = await startReceiver();
    await connectProjectChannel(workspace, "ENG", receiver.url, {
      types: ["task.created"],
    });
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
      assigneeId: ada.id,
    });
    written(
      await patchTask(workspace, ada.credentials, task.id, {
        statusId: project.statuses.done,
      }),
    );
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toEqual(["ada created ENG-1 Add CSV export"]);
  });
});

describe("what a personal channel posts", () => {
  test("a personal channel posts when someone else makes the user the holder, and not when the user does it themself", async () => {
    const { workspace, project, ada, mia } = await teamWithProject();
    const receiver = await startReceiver();
    await connectMyChannel(workspace, mia.credentials, receiver.url);
    await newTask(workspace, mia.credentials, {
      projectId: project.id,
      title: "Write the release notes",
      assigneeId: mia.id,
    });
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Fix the importer",
      assigneeId: mia.id,
    });
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toEqual([
      "ada assigned ENG-2 Fix the importer to mia",
    ]);
  });

  test("a write that changes the assignee and the delegate together posts one message", async () => {
    const { workspace, project, ada, mia } = await teamWithProject();
    const receiver = await startReceiver();
    const noa = await person(workspace, "noa");
    await setMember(workspace, "ENG", noa.id);
    const channel = await connectMyChannel(
      workspace,
      mia.credentials,
      receiver.url,
    );
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Ship the CLI",
      assigneeId: noa.id,
      delegateId: ada.id,
    });
    written(
      await patchTask(workspace, ada.credentials, task.id, {
        assigneeId: mia.id,
        delegateId: null,
      }),
    );
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toHaveLength(1);
    expect(spoken(receiver)[0]).toContain("ENG-1 Ship the CLI");
    expect(await deliveriesOf(workspace, channel.id)).toMatchObject([
      { state: "succeeded", attempt: 1 },
    ]);
  });

  test("a write that takes a task and delegates it tells the delegate that it was delegated to them", async () => {
    const { workspace, project, ada, mia } = await teamWithProject();
    const [receiver, own] = [await startReceiver(), await startReceiver()];
    await connectMyChannel(workspace, mia.credentials, receiver.url);
    await connectMyChannel(workspace, ada.credentials, own.url);
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Check radar",
    });
    written(
      await patchTask(workspace, ada.credentials, task.id, {
        assigneeId: ada.id,
        delegateId: mia.id,
      }),
    );
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toEqual([
      "ada delegated ENG-1 Check radar to mia",
    ]);
    expect(spoken(own)).toEqual([]);
  });

  test("a personal channel posts a mention only when mentions is true", async () => {
    const { workspace, project, ada, mia } = await teamWithProject();
    const mentioning = await startReceiver();
    const quiet = await startReceiver();
    await connectMyChannel(workspace, mia.credentials, mentioning.url, {
      mentions: true,
    });
    await connectMyChannel(workspace, ada.credentials, quiet.url, {
      mentions: false,
    });
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
    });
    await comment(
      workspace,
      ada.credentials,
      task.id,
      "@mia @ada the format is settled.",
    );
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(mentioning)).toEqual([
      "ada commented on ENG-1 Add CSV export",
    ]);
    expect(quiet.received).toEqual([]);
  });

  test("a message queued before the person left the Team is not posted and ends dead as not-visible", async () => {
    const { workspace, project, ada, mia } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectMyChannel(
      workspace,
      mia.credentials,
      receiver.url,
      { mentions: true },
    );
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
    });
    await comment(workspace, ada.credentials, task.id, "@mia any thoughts?");
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    expect(
      (
        await send(
          workspace.app,
          "DELETE",
          `/api/v1/projects/ENG/members/${mia.id}`,
          { as: workspace.admin },
        )
      ).status,
    ).toBe(204);
    expect(await sendDue(deps)).toBe(1);
    expect(receiver.received).toEqual([]);
    expect(await deliveriesOf(workspace, channel.id)).toMatchObject([
      { state: "dead", attempt: 1, lastStatus: null, lastError: "not-visible" },
    ]);
  });

  test("the query that reads task content for a personal channel checks the recipient", async () => {
    const { workspace, project, ada, mia } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectMyChannel(
      workspace,
      mia.credentials,
      receiver.url,
      { mentions: true },
    );
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
    });
    await comment(workspace, ada.credentials, task.id, "@mia any thoughts?");
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    const gate = await heldTransaction(workspace);
    await gate.query("LOCK TABLE task IN ACCESS EXCLUSIVE MODE");
    const sending = sendDue(deps);
    settledBeforeTeardown(sending);
    await untilWaitingOnALock(workspace, {
      waiters: [sending],
      blockedBy: gate.pid,
    });
    await gate.query(
      "DELETE FROM project_member WHERE project_id = $1 AND actor_id = $2",
      [project.id, mia.id],
    );
    await gate.end("COMMIT");
    expect(await sending).toBe(1);
    expect(receiver.received).toEqual([]);
    expect(await deliveriesOf(workspace, channel.id)).toMatchObject([
      { state: "dead", attempt: 1, lastStatus: null, lastError: "not-visible" },
    ]);
  });

  test("a personal channel posts nothing about an event the user may not read", async () => {
    const { workspace, project, ada } = await teamWithProject();
    const receiver = await startReceiver();
    const outsider = await person(workspace, "noa");
    const channel = await connectMyChannel(
      workspace,
      outsider.credentials,
      receiver.url,
      { mentions: true },
    );
    const task = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
    });
    await comment(workspace, ada.credentials, task.id, "@noa any thoughts?");
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toEqual([]);
    expect(await deliveriesOf(workspace, channel.id)).toEqual([]);
  });
});

describe("chat delivery", () => {
  test("a chat delivery reads a bounded preview, records the retry, and closes the connection", async () => {
    const workspace = await setUpWorkspace();
    onTestFinished(() => closePool(workspace.pool));
    const project = Project.parse(
      (
        await send(workspace.app, "GET", "/api/v1/projects/ACM", {
          as: workspace.admin,
        })
      ).body,
    );
    let closed = false;
    const preview = JSON.stringify({ retry_after: 900 }).padEnd(
      readResponseBytes,
    );
    const receiver = createServer((request, response) => {
      request.resume();
      request.once("end", () => {
        request.socket.once("close", () => {
          closed = true;
        });
        response.writeHead(429, { "content-type": "application/json" });
        response.write(`${preview}x`);
      });
    });
    receiver.listen(0, "127.0.0.1");
    await once(receiver, "listening");
    onTestFinished(() => {
      receiver.close();
      receiver.closeAllConnections();
    });
    const { port } = receiver.address() as AddressInfo;
    const channel = await connectProjectChannel(
      workspace,
      "ACM",
      `http://127.0.0.1:${port}`,
      {
        target: "discord",
        types: ["task.created"],
      },
    );
    await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Send one notice",
    });
    const delivery = dispatchOnce(dispatcherFor(workspace));
    try {
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2000 });
    } finally {
      receiver.closeAllConnections();
      await delivery;
    }
    const [recorded] = await deliveriesOf(workspace, channel.id);
    expect(recorded).toMatchObject({
      state: "pending",
      attempt: 0,
      lastStatus: 429,
      lastError: null,
    });
    expect(recorded?.waitsSeconds).toBeGreaterThan(800);
  });

  async function channelWithOneEvent(
    target: ChatTarget = "discord",
  ): Promise<{ team: Team; receiver: Receiver; channel: ChatIntegration }> {
    const team = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(
      team.workspace,
      "ENG",
      receiver.url,
      { target },
    );
    await newTask(team.workspace, team.ada.credentials, {
      projectId: team.project.id,
      title: "Add CSV export",
    });
    return { team, receiver, channel };
  }

  async function oneChatDelivery(table: "chat_delivery" | "chat_ping") {
    const { workspace, project, ada } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    if (table === "chat_ping") {
      expect((await ping(workspace, channel.id)).status).toBe(202);
    } else {
      await newTask(workspace, ada.credentials, {
        projectId: project.id,
        title: "Export",
      });
    }
    return { workspace, receiver, channel };
  }

  test("the channels of one Team have at most four deliveries in flight together", async () => {
    const { workspace, project, ada } = await teamWithProject();
    const receiver = await startReceiver();
    const gate = Promise.withResolvers<void>();
    const channels = maxInFlightPerReceiver + 1;
    receiver.respondWith(
      Array.from({ length: channels }, () => ({
        status: 204,
        beforeReplying: () => gate.promise,
      })),
    );
    for (let index = 0; index < channels; index += 1) {
      await connectProjectChannel(workspace, "ENG", receiver.url);
    }
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Export",
    });
    const deps = dispatcherFor(workspace);
    const inFlight: InFlight = new Map();
    const sends: Promise<void>[] = [];
    const start = () => startDue(deps, inFlight, (sent) => sends.push(sent));
    await fanOut(deps.db);
    expect(await start()).toBe(maxInFlightPerReceiver);
    expect(await start()).toBe(0);
    gate.resolve();
    await Promise.all(sends);
    expect(await start()).toBe(1);
    await Promise.all(sends);
    expect(receiver.received).toHaveLength(channels);
  });

  test.each(["chat_delivery", "chat_ping"] as const)(
    "a 410 locks the receiver then %s and ignores a lease that expired while blocked",
    async (table) => {
      const { workspace, receiver, channel } = await oneChatDelivery(table);
      await expectLeaseExpiresWhileBlocked(workspace, table, receiver, 410);
      expect(await reasonOf(workspace, "ENG", channel.id)).toBeNull();
    },
  );

  test.each(["chat_delivery", "chat_ping"] as const)(
    "a 410 locks the receiver before %s so deletion can cascade",
    async (table) => {
      const { workspace, receiver } = await oneChatDelivery(table);
      await expectReceiverLockedFirst(workspace, table, receiver);
    },
  );

  test.each(["chat_delivery", "chat_ping"] as const)(
    "an expired matching %s lease cannot record a reply or disable the channel",
    async (table) => {
      const { workspace, receiver, channel } = await oneChatDelivery(table);
      await expectExpiredClaimIgnored(workspace, table, receiver, 410);
      expect(await reasonOf(workspace, "ENG", channel.id)).toBeNull();
    },
  );

  test.each(["chat_delivery", "chat_ping"] as const)(
    "%s does not send after losing its claim before the request",
    async (table) => {
      const { workspace, receiver } = await oneChatDelivery(table);
      await expectLostClaimBeforeSend(workspace, table, receiver);
    },
  );

  test.each(["chat_delivery", "chat_ping"] as const)(
    "a channel paused after its %s was claimed gets no request",
    async (table) => {
      const { workspace, receiver, channel } = await oneChatDelivery(table);
      await expectNoRequestAfterReceiverChange(workspace, receiver, async () =>
        expect(
          (
            await patchChannel(workspace, channel.id, {
              disabledReason: "paused",
            })
          ).status,
        ).toBe(200),
      );
      const queued =
        table === "chat_ping"
          ? await pingsOf(workspace, channel.id)
          : await deliveriesOf(workspace, channel.id);
      expect(queued).toMatchObject([
        { state: "pending", attempt: 0, lastError: null },
      ]);
    },
  );

  test.each(["chat_delivery", "chat_ping"] as const)(
    "a stalled %s worker writes no request and preserves the later claim's success",
    async (table) => {
      const { workspace, receiver } = await oneChatDelivery(table);
      await expectStalledWorkerLeavesLaterDeliveryIntact(
        workspace,
        table,
        receiver,
      );
    },
  );

  test.each(["chat_delivery", "chat_ping"] as const)(
    "%s send budget refusals use retry backoff and disable the channel at exhaustion",
    async (table) => {
      const { workspace, receiver, channel } = await oneChatDelivery(table);
      await expectRefusedSendsExhaustRetries(
        workspace,
        table,
        receiver,
        chatRetryDelaysSeconds,
      );
      expect(await reasonOf(workspace, "ENG", channel.id)).toBe("failing");
    },
  );

  test.each(["chat_delivery", "chat_ping"] as const)(
    "a stale %s reply cannot change the new claim or disable its channel",
    async (table) => {
      const { workspace, receiver, channel } = await oneChatDelivery(table);
      await expectLostClaimDuringSend(workspace, table, receiver, 410);
      expect(await reasonOf(workspace, "ENG", channel.id)).toBeNull();
    },
  );

  test("a Discord 404 disables the integration as gone after one attempt", async () => {
    const { team, receiver, channel } = await channelWithOneEvent();
    receiver.respondWith([discordUnknownWebhook]);
    await dispatchOnce(dispatcherFor(team.workspace));
    expect(receiver.received).toHaveLength(1);
    expect(await reasonOf(team.workspace, "ENG", channel.id)).toBe("gone");
    expect(await deliveriesOf(team.workspace, channel.id)).toMatchObject([
      { state: "dead", attempt: 1, lastStatus: 404 },
    ]);
  });

  test("a Slack no_service body disables the integration as gone, whatever the status", async () => {
    const { team, receiver, channel } = await channelWithOneEvent("slack");
    receiver.respondWith([slackSays("no_service")]);
    await dispatchOnce(dispatcherFor(team.workspace));
    expect(await reasonOf(team.workspace, "ENG", channel.id)).toBe("gone");
    expect(await deliveriesOf(team.workspace, channel.id)).toMatchObject([
      { state: "dead", attempt: 1, lastStatus: 200 },
    ]);
  });

  test("a Slack 403 action_prohibited is retried without disabling the integration", async () => {
    const { team, receiver, channel } = await channelWithOneEvent("slack");
    receiver.respondWith([slackSays("action_prohibited", 403), slackAccepted]);
    await dispatchOnce(dispatcherFor(team.workspace));
    expect(await reasonOf(team.workspace, "ENG", channel.id)).toBeNull();
    expect(await deliveriesOf(team.workspace, channel.id)).toMatchObject([
      { state: "pending", attempt: 1, lastStatus: 403 },
    ]);
    await makeDue(team.workspace);
    await dispatchOnce(dispatcherFor(team.workspace));
    expect(await deliveriesOf(team.workspace, channel.id)).toMatchObject([
      { state: "succeeded", attempt: 2 },
    ]);
  });

  test.each(textChanges)(
    "a chat message that failed before %s goes out with the text of now",
    async (_, on, changed) => {
      const { workspace, project, ada, mia } = await teamWithProject();
      const receiver = await startReceiver();
      await connectProjectChannel(workspace, "ENG", receiver.url, {
        types: ["task.assigned", "task.delegated", "comment.created"],
      });
      const task = await newTask(workspace, mia.credentials, {
        projectId: project.id,
        title: "Export",
      });
      const changeText = await writeText(
        workspace,
        ada.credentials,
        task,
        mia.id,
        on,
        "At first this",
      );
      receiver.respondWith([serviceBroken]);
      await dispatchOnce(dispatcherFor(workspace));
      await changeText(changed);
      await makeDue(workspace);
      await sendDue(dispatcherFor(workspace));
      const line = {
        assigneeId: "ada assigned ENG-1 Export to mia",
        delegateId: "ada delegated ENG-1 Export to mia",
        comment: "ada commented on ENG-1 Export",
      }[on];
      expect(spoken(receiver)).toEqual([line, line]);
      expect(excerpts(receiver)).toEqual([
        "At first this",
        changed ?? undefined,
      ]);
    },
  );

  test("a 429 waits for Retry-After, from the header and from Discord's retry_after body", async () => {
    const header = await channelWithOneEvent("slack");
    header.receiver.respondWith([rateLimitedByHeader(900)]);
    await dispatchOnce(dispatcherFor(header.team.workspace));
    const [waited] = await deliveriesOf(
      header.team.workspace,
      header.channel.id,
    );
    expect(waited?.waitsSeconds).toBeGreaterThan(800);

    const body = await channelWithOneEvent();
    body.receiver.respondWith([discordRateLimitedInBody(900)]);
    await dispatchOnce(dispatcherFor(body.team.workspace));
    const [told] = await deliveriesOf(body.team.workspace, body.channel.id);
    expect(told?.waitsSeconds).toBeGreaterThan(800);
  });

  test("a chat delivery stops after four attempts and disables the integration as failing", async () => {
    const { team, receiver, channel } = await channelWithOneEvent();
    receiver.respondWith(Array(chatMaxAttempts).fill(serviceBroken));
    for (let attempt = 0; attempt < chatMaxAttempts; attempt++) {
      await makeDue(team.workspace);
      await dispatchOnce(dispatcherFor(team.workspace));
    }
    expect(receiver.received).toHaveLength(chatMaxAttempts);
    expect(await deliveriesOf(team.workspace, channel.id)).toMatchObject([
      { state: "dead", attempt: chatMaxAttempts, lastStatus: 500 },
    ]);
    expect(await reasonOf(team.workspace, "ENG", channel.id)).toBe("failing");
  });

  test("a last attempt still in flight when the integration is resumed does not disable it again", async () => {
    const { team, receiver, channel } = await channelWithOneEvent();
    const pauseAndResume = async () => {
      for (const disabledReason of ["paused", null]) {
        const sent = await patchChannel(team.workspace, channel.id, {
          disabledReason,
        });
        expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      }
    };
    receiver.respondWith([
      ...Array(chatMaxAttempts - 1).fill(serviceBroken),
      { ...serviceBroken, beforeReplying: pauseAndResume },
    ]);
    for (let attempt = 0; attempt < chatMaxAttempts; attempt++) {
      await makeDue(team.workspace);
      await dispatchOnce(dispatcherFor(team.workspace));
    }
    expect(receiver.received).toHaveLength(chatMaxAttempts);
    expect(await reasonOf(team.workspace, "ENG", channel.id)).toBeNull();
  });

  test.each([
    { channel: "team", answer: discordUnknownWebhook, failedBefore: 0 },
    { channel: "team", answer: serviceBroken, failedBefore: 0 },
    {
      channel: "team",
      answer: serviceBroken,
      failedBefore: chatMaxAttempts - 1,
    },
    { channel: "personal", answer: discordUnknownWebhook, failedBefore: 0 },
    { channel: "personal", answer: serviceBroken, failedBefore: 0 },
    {
      channel: "personal",
      answer: serviceBroken,
      failedBefore: chatMaxAttempts - 1,
    },
  ] as const)(
    "a $answer.status after $failedBefore failed attempts, from the address of a $channel channel that is replaced while it answers, does not count, and this message and the next go to the new address",
    async ({ channel: kind, answer, failedBefore }) => {
      const { workspace, project, ada, mia } = await teamWithProject();
      const before = await startReceiver();
      const after = await startReceiver();
      const { id } =
        kind === "team"
          ? await connectProjectChannel(workspace, "ENG", before.url)
          : await connectMyChannel(workspace, ada.credentials, before.url);
      const assignToAda = (title: string) =>
        newTask(workspace, mia.credentials, {
          projectId: project.id,
          title,
          assigneeId: ada.id,
        });
      const disabledReason = async () => {
        const { rows } = await workspace.pool.query(
          "SELECT disabled_reason FROM chat_integration WHERE id = $1",
          [id],
        );
        return rows[0].disabled_reason;
      };
      await assignToAda("Add CSV export");
      const deps = dispatcherFor(workspace);
      await fanOut(deps.db);
      await workspace.pool.query("UPDATE chat_delivery SET attempt = $1", [
        failedBefore,
      ]);
      const queued = await deliveriesOf(workspace, id);
      before.respondWith([
        {
          ...answer,
          beforeReplying: async () => {
            const moved = await patchChannel(
              workspace,
              id,
              { url: after.url },
              kind === "team" ? workspace.admin : ada.credentials,
            );
            expect(moved.status, JSON.stringify(moved.body)).toBe(200);
          },
        },
      ]);
      expect(await sendDue(deps)).toBe(1);
      expect(before.received).toHaveLength(1);
      expect(await disabledReason()).toBeNull();
      expect(await deliveriesOf(workspace, id)).toMatchObject(
        queued.map((_, index) => ({
          state: "pending",
          attempt: failedBefore,
          lastStatus: index === 0 ? answer.status : null,
        })),
      );

      await makeDue(workspace);
      await assignToAda("Update the changelog");
      await dispatchOnce(deps);
      expect(before.received).toHaveLength(1);
      const lines = spoken(after);
      expect(lines.some((line) => line.includes("Add CSV export"))).toBe(true);
      expect(lines.some((line) => line.includes("Update the changelog"))).toBe(
        true,
      );
      expect(await disabledReason()).toBeNull();
    },
  );

  test("a ping whose address is replaced while it answers 404 leaves the channel on and goes to the new address", async () => {
    const { workspace, receiver, channel } = await oneChatDelivery("chat_ping");
    const after = await startReceiver();
    receiver.respondWith([
      {
        ...discordUnknownWebhook,
        beforeReplying: async () => {
          const moved = await patchChannel(workspace, channel.id, {
            url: after.url,
          });
          expect(moved.status, JSON.stringify(moved.body)).toBe(200);
        },
      },
    ]);
    const deps = dispatcherFor(workspace);
    expect(await sendDue(deps)).toBe(1);
    expect(await reasonOf(workspace, "ENG", channel.id)).toBeNull();
    await makeDue(workspace);
    expect(await sendDue(deps)).toBe(1);
    expect(receiver.received).toHaveLength(1);
    expect(spoken(after)).toEqual([connectedLine]);
  });

  test.each([0, chatMaxAttempts - 1])(
    "a stored address that cannot be opened, replaced while the failure after %i failed attempts is recorded, does not count",
    async (failedBefore) => {
      const { workspace, receiver, channel } =
        await oneChatDelivery("chat_delivery");
      const deps = dispatcherFor(workspace);
      await fanOut(deps.db);
      await workspace.pool.query("UPDATE chat_delivery SET attempt = $1", [
        failedBefore,
      ]);
      const { rows } = await workspace.pool.query(
        "SELECT url FROM chat_integration",
      );
      await workspace.pool.query(
        "UPDATE chat_integration SET url = '\\x00'::bytea",
      );
      const repairing = await heldTransaction(workspace);
      await repairing.query("UPDATE chat_integration SET url = $1", [
        rows[0].url,
      ]);
      const sending = sendDue(deps);
      settledBeforeTeardown(sending);
      await untilWaitingOnALock(workspace, {
        waiters: [sending],
        blockedBy: repairing.pid,
      });
      await repairing.end("COMMIT");
      expect(await sending).toBe(1);
      expect(await deliveriesOf(workspace, channel.id)).toMatchObject([
        { state: "pending", attempt: failedBefore },
      ]);
      expect(await reasonOf(workspace, "ENG", channel.id)).toBeNull();
      await makeDue(workspace);
      expect(await sendDue(deps)).toBe(1);
      expect(receiver.received).toHaveLength(1);
    },
  );

  test("an integration whose URL cannot be opened fails alone, and the others in the batch still post", async () => {
    const { team, receiver, channel } = await channelWithOneEvent();
    const unreadable = await startReceiver();
    const broken = await connectProjectChannel(
      team.workspace,
      "ENG",
      unreadable.url,
    );
    await team.workspace.pool.query(
      "UPDATE chat_integration SET url = '\\x00'::bytea WHERE id = $1",
      [broken.id],
    );
    await newTask(team.workspace, team.ada.credentials, {
      projectId: team.project.id,
      title: "Update the changelog",
    });
    await dispatchOnce(dispatcherFor(team.workspace));
    expect(spoken(receiver)).toEqual([
      "ada created ENG-1 Add CSV export",
      "ada created ENG-2 Update the changelog",
    ]);
    expect(await deliveriesOf(team.workspace, channel.id)).toMatchObject([
      { state: "succeeded" },
      { state: "succeeded" },
    ]);
    expect(unreadable.received).toEqual([]);
    expect(await deliveriesOf(team.workspace, broken.id)).toMatchObject([
      { state: "pending", attempt: 1 },
    ]);
  });

  test("a send to a URL that became blocked records egress-blocked and stays pending", async () => {
    const { team, receiver, channel } = await channelWithOneEvent();
    await dispatchOnce(
      dispatcherFor(team.workspace, parseEgressAllow(undefined)),
    );
    expect(receiver.received).toEqual([]);
    expect(await deliveriesOf(team.workspace, channel.id)).toMatchObject([
      { state: "pending", attempt: 1, lastError: "egress-blocked" },
    ]);
  });

  test("a paused integration posts nothing, and resuming it skips what happened while it was paused", async () => {
    const { workspace, project, ada } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    expect(
      (await patchChannel(workspace, channel.id, { disabledReason: "paused" }))
        .status,
    ).toBe(200);
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export",
    });
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toEqual([]);
    expect(
      (await patchChannel(workspace, channel.id, { disabledReason: null }))
        .status,
    ).toBe(200);
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Update the changelog",
    });
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toEqual([
      "ada created ENG-2 Update the changelog",
    ]);
  });
});

describe("pinging a chat channel", () => {
  test("a ping posts exactly the connected line to that channel alone, with no task data, and mentions nobody on Discord or Slack", async () => {
    const { workspace, project, ada } = await teamWithProject();
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Add CSV export @everyone",
    });
    const discord = await startReceiver();
    const slack = await startReceiver();
    const unpinged = await startReceiver();
    const projectChannel = await connectProjectChannel(
      workspace,
      "ENG",
      discord.url,
    );
    const personalChannel = await connectMyChannel(
      workspace,
      ada.credentials,
      slack.url,
      { target: "slack" },
    );
    await connectProjectChannel(workspace, "ENG", unpinged.url);

    const pinged = await ping(workspace, projectChannel.id);
    expect(pinged.status).toBe(202);
    expect(pinged.body).toBeNull();
    expect(
      (await ping(workspace, personalChannel.id, ada.credentials)).status,
    ).toBe(202);
    await dispatchOnce(dispatcherFor(workspace));

    expect(posted(discord)).toEqual([
      { content: connectedLine, allowed_mentions: { parse: [] } },
    ]);
    expect(posted(slack)).toEqual([
      {
        text: connectedLine,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: connectedLine } },
        ],
      },
    ]);
    expect(unpinged.received).toEqual([]);
  });

  test("only the channel's managers may ping it, and anyone else gets the not-found PATCH answers them", async () => {
    const { workspace, ada, mia } = await teamWithProject();
    const receiver = await startReceiver();
    const projectChannel = await connectProjectChannel(
      workspace,
      "ENG",
      receiver.url,
    );
    const adasChannel = await connectMyChannel(
      workspace,
      ada.credentials,
      receiver.url,
    );
    const buildBot = await addAgent(workspace, "build-bot");
    await setMember(workspace, "ENG", buildBot.id);
    const asAgent = await agentToken(workspace, buildBot);

    const outsiders: [string, Credentials][] = [
      [projectChannel.id, mia.credentials],
      [projectChannel.id, asAgent],
      [adasChannel.id, mia.credentials],
    ];
    for (const [id, as] of outsiders) {
      refused(await patchChannel(workspace, id, {}, as), "not-found");
      refused(await ping(workspace, id, as), "not-found");
    }
    const managers: [string, Credentials][] = [
      [projectChannel.id, ada.credentials],
      [projectChannel.id, workspace.admin],
      [adasChannel.id, ada.credentials],
    ];
    for (const [id, as] of managers) {
      expect((await ping(workspace, id, as)).status).toBe(202);
    }
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toEqual(
      Array(managers.length).fill(connectedLine),
    );
  });

  test("a person sends 3 test messages in a row over all their channels, then one every 20 seconds, and a refused one queues nothing", async () => {
    const { workspace, ada } = await teamWithProject();
    const { app, advance } = withOwnClock(workspace);
    const projectChannel = await connectProjectChannel(
      workspace,
      "ENG",
      "http://127.0.0.1:1/",
    );
    const adasChannel = await connectMyChannel(
      workspace,
      ada.credentials,
      "http://127.0.0.1:1/",
    );
    const clocked = { ...workspace, app };
    const adaPings = (id: string) => ping(clocked, id, ada.credentials);
    const queued = async () =>
      (await pingsOf(workspace, projectChannel.id)).length +
      (await pingsOf(workspace, adasChannel.id)).length;

    expect((await adaPings(projectChannel.id)).status).toBe(202);
    expect((await adaPings(adasChannel.id)).status).toBe(202);
    expect((await adaPings(projectChannel.id)).status).toBe(202);
    for (const { id } of [projectChannel, adasChannel]) {
      const over = await adaPings(id);
      refused(over, "rate-limited");
      expect(over.headers.get("retry-after")).toBe("20");
    }
    expect(await queued()).toBe(3);

    expect((await ping(clocked, projectChannel.id)).status).toBe(202);
    expect(await queued()).toBe(4);

    advance(19_000);
    const early = await adaPings(projectChannel.id);
    refused(early, "rate-limited");
    expect(early.headers.get("retry-after")).toBe("1");
    advance(1_000);
    expect((await adaPings(projectChannel.id)).status).toBe(202);
    refused(await adaPings(projectChannel.id), "rate-limited");
    advance(60_000);
    for (let sent = 0; sent < 3; sent++) {
      expect((await adaPings(projectChannel.id)).status).toBe(202);
    }
    refused(await adaPings(projectChannel.id), "rate-limited");
    expect(await queued()).toBe(8);
  });

  test("a ping that is not found or meets a paused channel does not count toward the limit", async () => {
    const { workspace, ada } = await teamWithProject();
    const { app } = withOwnClock(workspace);
    const clocked = { ...workspace, app };
    const url = "http://127.0.0.1:1/";
    const paused = await connectProjectChannel(workspace, "ENG", url);
    await patchChannel(workspace, paused.id, { disabledReason: "paused" });
    const active = await connectProjectChannel(workspace, "ENG", url);
    for (let sent = 0; sent < 4; sent++) {
      refused(await ping(clocked, randomUUID(), ada.credentials), "not-found");
      const quiet = await ping(clocked, paused.id, ada.credentials);
      expect(quiet.status).toBe(202);
    }
    for (let sent = 0; sent < 3; sent++) {
      const sentNow = await ping(clocked, active.id, ada.credentials);
      expect(sentNow.status).toBe(202);
    }
    const over = await ping(clocked, active.id, ada.credentials);
    refused(over, "rate-limited");
    const quiet = await ping(clocked, paused.id, ada.credentials);
    expect(quiet.status).toBe(202);
  });

  test("an agent that manages a team's channel has a limit of its own, apart from its hourly requests", async () => {
    const { workspace } = await teamWithProject();
    const { app } = withOwnClock(workspace);
    const clocked = { ...workspace, app };
    const url = "http://127.0.0.1:1/";
    const channel = await connectProjectChannel(workspace, "ENG", url);
    const buildBot = await addAgent(workspace, "build-bot");
    await setMember(workspace, "ENG", buildBot.id, "admin");
    const asAgent = await agentToken(workspace, buildBot);
    for (let sent = 0; sent < 3; sent++) {
      const queued = await ping(clocked, channel.id, asAgent);
      expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    }
    const over = await ping(clocked, channel.id, asAgent);
    refused(over, "rate-limited");
    expect(over.headers.get("x-ratelimit-requests-limit")).toBe("5000");
    expect(over.headers.get("x-ratelimit-requests-remaining")).toBe("4996");
    expect((await ping(clocked, channel.id)).status).toBe(202);
  });

  test("a ping to an unknown chat integration is not-found", async () => {
    const workspace = await setUpWorkspace();
    refused(await ping(workspace, randomUUID()), "not-found");
  });

  test("a ping to a private or plain-http URL is refused at send unless RESOLAY_EGRESS_ALLOW lists it", async () => {
    const { workspace } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    expect((await ping(workspace, channel.id)).status).toBe(202);

    await dispatchOnce(dispatcherFor(workspace, parseEgressAllow(undefined)));
    expect(receiver.received).toEqual([]);
    expect(await pingsOf(workspace, channel.id)).toMatchObject([
      { state: "pending", attempt: 1, lastError: "egress-blocked" },
    ]);

    await makeDue(workspace);
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toEqual([connectedLine]);
  });

  test("a chat ping locks the receiver before inserting the delivery", async () => {
    const { workspace } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT id FROM chat_integration WHERE id = $1 FOR UPDATE",
      [channel.id],
    );
    const queuing = ping(workspace, channel.id);
    settledBeforeTeardown(queuing);
    await untilWaitingOnALock(workspace, {
      waiters: [queuing],
      blockedBy: holder.pid,
    });
    await holder.query("LOCK TABLE chat_ping IN SHARE MODE NOWAIT");
    await holder.end("ROLLBACK");
    expect((await queuing).status).toBe(202);
    expect(await pingsOf(workspace, channel.id)).toHaveLength(1);
  });

  test.each([
    ["paused", "UPDATE chat_integration SET disabled_reason = 'paused'", 202],
    ["removed", "DELETE FROM chat_integration", 404],
  ])(
    "a ping that waits while its channel is %s queues nothing and does not count toward the limit",
    async (_, change, status) => {
      const { workspace } = await teamWithProject();
      const url = "http://127.0.0.1:1/";
      const channel = await connectProjectChannel(workspace, "ENG", url);
      const holder = await heldTransaction(workspace);
      await holder.query("SELECT id FROM chat_integration FOR UPDATE");
      const queuing = ping(workspace, channel.id);
      settledBeforeTeardown(queuing);
      await untilWaitingOnALock(workspace, {
        waiters: [queuing],
        blockedBy: holder.pid,
      });
      await holder.query(change);
      await holder.end("COMMIT");
      expect((await queuing).status).toBe(status);
      expect(await pingsOf(workspace, channel.id)).toEqual([]);
      const { rows } = await workspace.pool.query(
        "SELECT key FROM rate_limit_bucket WHERE key LIKE 'chat-test:%'",
      );
      expect(rows).toEqual([]);
    },
  );

  test("a ping to a paused channel is accepted and queues nothing", async () => {
    const { workspace } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    expect(
      (await patchChannel(workspace, channel.id, { disabledReason: "paused" }))
        .status,
    ).toBe(200);
    expect((await ping(workspace, channel.id)).status).toBe(202);
    expect(await pingsOf(workspace, channel.id)).toEqual([]);

    expect(
      (await patchChannel(workspace, channel.id, { disabledReason: null }))
        .status,
    ).toBe(200);
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toEqual([]);
  });

  test("a ping queued before the channel is paused posts nothing, and resuming the channel drops it", async () => {
    const { workspace } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    expect((await ping(workspace, channel.id)).status).toBe(202);
    expect(
      (await patchChannel(workspace, channel.id, { disabledReason: "paused" }))
        .status,
    ).toBe(200);
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toEqual([]);

    expect(
      (await patchChannel(workspace, channel.id, { disabledReason: null }))
        .status,
    ).toBe(200);
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toEqual([]);

    expect((await ping(workspace, channel.id)).status).toBe(202);
    await dispatchOnce(dispatcherFor(workspace));
    expect(spoken(receiver)).toEqual([connectedLine]);
  });

  test("a ping that Discord answers 404 disables the channel as gone, as a notification does", async () => {
    const { workspace } = await teamWithProject();
    const receiver = await startReceiver();
    const channel = await connectProjectChannel(workspace, "ENG", receiver.url);
    receiver.respondWith([discordUnknownWebhook]);
    expect((await ping(workspace, channel.id)).status).toBe(202);
    await dispatchOnce(dispatcherFor(workspace));
    expect(receiver.received).toHaveLength(1);
    expect(await reasonOf(workspace, "ENG", channel.id)).toBe("gone");
  });

  test("a finished ping is pruned at the next prune, and a ping still queued is kept", async () => {
    const { workspace } = await teamWithProject();
    const receiver = await startReceiver();
    const posting = await connectProjectChannel(workspace, "ENG", receiver.url);
    const paused = await connectProjectChannel(workspace, "ENG", receiver.url);
    for (const channel of [posting, paused]) {
      expect((await ping(workspace, channel.id)).status).toBe(202);
    }
    expect(
      (await patchChannel(workspace, paused.id, { disabledReason: "paused" }))
        .status,
    ).toBe(200);
    await dispatchOnce(dispatcherFor(workspace));
    expect(await pingsOf(workspace, posting.id)).toMatchObject([
      { state: "succeeded" },
    ]);

    await pruneExpired(dispatcherFor(workspace).db);
    expect(await pingsOf(workspace, posting.id)).toEqual([]);
    expect(await pingsOf(workspace, paused.id)).toMatchObject([
      { state: "pending" },
    ]);
  });
});
