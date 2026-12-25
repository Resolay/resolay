import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chatChannelsPerPerson,
  createAgentRoute,
  createMyChatIntegrationRoute,
  createTaskRoute,
  listProjectsRoute,
  meRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi, signedInApi } from "./api.ts";
import { admin } from "./instance.ts";
import { newReader } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

async function firstProject() {
  const api = await signedInApi(admin);
  const [project] = await api.requestAll(listProjectsRoute);
  if (!project) throw new Error("Setup creates a first project");
  return { api, project };
}

test("a project admin adds a Slack channel that shows only the URL's host and last four characters, then pauses, resumes, and deletes it", async ({
  page,
}) => {
  const { project } = await firstProject();
  const url = "http://127.0.0.1:9/services/T0001/B0001/s3cr3tAbcd";
  const hint = "127.0.0.1:9…Abcd";
  const name = `Slack channel ${hint}`;

  await signIn(page, admin);
  await page.goto(`/teams/${project.key}/settings`);
  const channels = page.getByRole("region", { name: "Chat channels" });
  await expect(channels.getByText("No channels.")).toBeVisible();
  await channels.getByLabel("Service").selectOption({ label: "Slack" });
  await channels.getByLabel("Webhook URL").fill(url);
  await channels.getByRole("button", { name: "Add channel" }).click();
  await expect(channels.getByRole("listitem")).toHaveCount(1);
  await expect(channels.getByLabel("Webhook URL")).toHaveValue("");

  await page.reload();
  const listed = channels.getByRole("listitem");
  await expect(listed).toContainText("Slack");
  await expect(listed).toContainText(hint);
  await expect(listed).not.toContainText("Paused");
  await expect(page.getByText(url)).toHaveCount(0);
  await expect(page.getByText("s3cr3t")).toHaveCount(0);
  await expect(channels.getByLabel("Webhook URL")).toHaveValue("");

  await listed.getByRole("button", { name: `Pause ${name}` }).click();
  await expect(listed).toContainText("Paused");
  await listed.getByRole("button", { name: `Resume ${name}` }).click();
  await expect(
    listed.getByRole("button", { name: `Pause ${name}` }),
  ).toBeVisible();
  await expect(listed).not.toContainText("Paused");
  await listed.getByRole("button", { name: `Delete ${name}` }).click();
  await expect(channels.getByText("No channels.")).toBeVisible();
});

test("a project admin sends a test message, the Discord channel receives only the connected line, and a paused channel offers no test message", async ({
  page,
}) => {
  const bodies: unknown[] = [];
  const receiver = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.writeHead(204).end();
    });
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  try {
    const { port } = receiver.address() as AddressInfo;
    const name = `Discord channel 127.0.0.1:${port}…test`;
    const { project } = await firstProject();

    await signIn(page, admin);
    await page.goto(`/teams/${project.key}/settings`);
    const channels = page.getByRole("region", { name: "Chat channels" });
    await channels.getByLabel("Service").selectOption({ label: "Discord" });
    await channels
      .getByLabel("Webhook URL")
      .fill(`http://127.0.0.1:${port}/api/webhooks/1/test`);
    await channels.getByRole("button", { name: "Add channel" }).click();
    const listed = channels.getByRole("listitem");
    const sendTest = listed.getByRole("button", {
      name: `Send test message to ${name}`,
    });

    await sendTest.click();
    await expect(listed.getByRole("status")).toHaveText("Test message queued.");
    await expect
      .poll(() => bodies, { timeout: 15_000 })
      .toEqual([
        {
          content: "Resolay is connected to this channel.",
          allowed_mentions: { parse: [] },
        },
      ]);

    await listed.getByRole("button", { name: `Pause ${name}` }).click();
    await expect(listed).toContainText("Paused");
    await expect(sendTest).toHaveCount(0);
    await expect(listed.getByRole("status")).toHaveCount(0);
    await listed.getByRole("button", { name: `Delete ${name}` }).click();
    await expect(channels.getByText("No channels.")).toBeVisible();
  } finally {
    receiver.closeAllConnections();
    receiver.close();
  }
});

test("a webhook URL on a private address that the egress allow list does not name is refused at save, and no channel is added", async ({
  page,
}) => {
  const { project } = await firstProject();

  await signIn(page, admin);
  await page.goto(`/teams/${project.key}/settings`);
  const channels = page.getByRole("region", { name: "Chat channels" });
  await channels.getByLabel("Webhook URL").fill("http://10.0.0.1/hook");
  await channels.getByRole("button", { name: "Add channel" }).click();
  await expect(channels.getByRole("alert")).toContainText(
    "The URL is not an allowed destination",
  );

  await page.reload();
  await expect(channels.getByText("No channels.")).toBeVisible();
});

test("the form says that a person has at most 20 personal channels when they add one more", async ({
  page,
}) => {
  const { api, project } = await firstProject();
  const reader = await newReader(api, project);
  const url = "http://127.0.0.1:9/hook";
  for (let index = 0; index < chatChannelsPerPerson; index += 1) {
    await reader.api.request(createMyChatIntegrationRoute, {
      body: { target: "slack", url, mentions: false },
    });
  }

  await signIn(page, reader.credentials);
  await page.goto("/settings/account/notifications");
  const channels = page.getByRole("region", { name: "Chat channels" });
  await channels.getByLabel("Webhook URL").fill(url);
  await channels.getByRole("button", { name: "Add channel" }).click();
  await expect(channels.getByRole("alert")).toHaveText(
    "A person has at most 20 chat channels of their own",
  );
  await expect(channels.getByRole("listitem")).toHaveCount(
    chatChannelsPerPerson,
  );
});

test("a personal Discord channel whose URL is gone stops posting and tells its creator, and Resume posts again", async ({
  page,
}) => {
  const received: string[] = [];
  const receiver = createServer((request, response) => {
    received.push(`${request.method} ${request.url}`);
    request.resume();
    response.writeHead(404).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  try {
    const { port } = receiver.address() as AddressInfo;
    const name = `Discord channel 127.0.0.1:${port}…gone`;
    const { api, project } = await firstProject();
    const me = await api.request(meRoute);
    const agent = await api.request(createAgentRoute, {
      body: { handle: "herald", displayName: "Herald" },
    });
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: agent.id },
      body: { role: "member" },
    });
    const asAgent = await agentApi(agent, "read tasks:write");

    await signIn(page, admin);
    const menu = await openWorkspaceMenu(page);
    await menu.getByRole("menuitem", { name: "Settings" }).click();
    await expect(
      page.getByRole("heading", { name: "Notifications", exact: true }),
    ).toBeVisible();
    const channels = page.getByRole("region", { name: "Chat channels" });
    await expect(
      channels.getByLabel("Also post comments that mention me"),
    ).toBeChecked();
    await channels.getByLabel("Service").selectOption({ label: "Discord" });
    await channels
      .getByLabel("Webhook URL")
      .fill(`http://127.0.0.1:${port}/api/webhooks/1/gone`);
    await channels.getByRole("button", { name: "Add channel" }).click();
    await expect(
      channels.getByRole("button", { name: `Pause ${name}` }),
    ).toBeVisible();

    const { task } = await asAgent.request(createTaskRoute, {
      body: { projectId: project.id, title: "Check the release notes" },
    });
    await asAgent.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { assigneeId: me.id, handoffNote: "Over to you." },
    });

    const listed = channels.getByRole("listitem");
    await expect(async () => {
      await page.reload();
      await expect(listed.getByRole("alert")).toHaveText(
        "Posting stopped because the channel's URL is gone. Resume posts again.",
        { timeout: 2_000 },
      );
    }).toPass({ timeout: 30_000 });
    expect(received).toContain("POST /api/webhooks/1/gone");
    await expect(listed).toContainText("Stopped");

    await listed.getByRole("button", { name: `Resume ${name}` }).click();
    await expect(
      listed.getByRole("button", { name: `Pause ${name}` }),
    ).toBeVisible();
    await expect(listed.getByRole("alert")).toHaveCount(0);
    await expect(listed).not.toContainText("Stopped");
    await listed.getByRole("button", { name: `Delete ${name}` }).click();
    await expect(channels.getByText("No channels.")).toBeVisible();
  } finally {
    receiver.closeAllConnections();
    receiver.close();
  }
});
