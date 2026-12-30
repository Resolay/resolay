import { sessionCookieName } from "@resolay/schema";
import { expect, test } from "vitest";
import { startDispatcher } from "../src/events/dispatcher.ts";
import { type Credentials, dispatcherFor, listen } from "./client.ts";
import { addAgent, agentToken, setMember, setUpWorkspace } from "./fixtures.ts";
import { startReceiver } from "./receiver.ts";
import { person, projectWithStatuses } from "./task-fixtures.ts";

async function call(
  server: string,
  as: Credentials,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const headers = new Headers({
    "content-type": "application/json",
    origin: "https://resolay.test",
  });
  if (as.kind === "session") {
    headers.set("cookie", `${sessionCookieName}=${as.sessionId}`);
  }
  if (as.kind === "token") headers.set("authorization", `Bearer ${as.secret}`);
  const response = await fetch(`${server}/api/v1${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test("a hand-back posts exactly one message to the user's personal Discord and Slack channels, naming the task and the note, linking to the task, and pinging nobody for @everyone in the title", async () => {
  const workspace = await setUpWorkspace();
  const mia = await person(workspace, "mia");
  const project = await projectWithStatuses(workspace, mia.credentials, "ENG");
  const buildBot = await addAgent(workspace, "build-bot");
  await setMember(workspace, "ENG", buildBot.id, "member", mia.credentials);
  const asBuildBot = await agentToken(workspace, buildBot);
  const discord = await startReceiver();
  const slack = await startReceiver();
  slack.respondWith([{ status: 200, body: "ok" }]);
  const server = await listen(workspace.app);
  const stopDispatcher = await startDispatcher(
    workspace.pool,
    dispatcherFor(workspace),
  );
  try {
    for (const [target, receiver] of [
      ["discord", discord],
      ["slack", slack],
    ] as const) {
      const connected = await call(
        server,
        mia.credentials,
        "POST",
        "/me/chat-integrations",
        { target, url: receiver.url, mentions: false },
      );
      expect(connected.status, JSON.stringify(connected.body)).toBe(201);
    }
    const created = await call(server, mia.credentials, "POST", "/tasks", {
      projectId: project.id,
      title: "@everyone Add CSV export",
      assigneeId: mia.id,
      delegateId: buildBot.id,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const handedBack = await call(server, asBuildBot, "PATCH", "/tasks/ENG-1", {
      delegateId: null,
      handoffNote: "The export is ready for review.",
    });
    expect(handedBack.status, JSON.stringify(handedBack.body)).toBe(200);
    await Promise.all([discord.waitFor(1), slack.waitFor(1)]);
  } finally {
    await stopDispatcher();
  }

  expect([discord.received.length, slack.received.length]).toEqual([1, 1]);
  const taskUrl = "https://resolay.test/tasks/ENG-1";
  const [toDiscord] = discord.received.map(({ body }) => JSON.parse(body));
  expect(toDiscord).toEqual({
    content: `build-bot handed [ENG-1](${taskUrl}) @everyone Add CSV export back to mia`,
    embeds: [
      {
        title: "ENG-1 @everyone Add CSV export",
        url: taskUrl,
        description: "The export is ready for review.",
        color: expect.any(Number),
      },
    ],
    allowed_mentions: { parse: [] },
  });
  const [toSlack] = slack.received.map(({ body }) => JSON.parse(body));
  expect(toSlack).toEqual({
    text: "build-bot handed ENG-1 @everyone Add CSV export back to mia",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `build-bot handed <${taskUrl}|ENG-1> @everyone Add CSV export back to mia`,
        },
      },
      {
        type: "section",
        text: {
          type: "plain_text",
          text: "The export is ready for review.",
          emoji: false,
        },
      },
    ],
  });
  expect(slack.received[0]?.body).not.toMatch(/<!|link_names/);
}, 20_000);
