import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  createAgentRoute,
  createCommentRoute,
  createTaskRoute,
  listAgentTokensRoute,
  listProjectsRoute,
  listStatusesRoute,
  meRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi, signedInApi } from "./api.ts";
import { admin } from "./instance.ts";
import { signIn } from "./sign-in.ts";

test.use({
  locale: "en-US",
  timezoneId: "UTC",
  permissions: ["clipboard-read", "clipboard-write"],
});

async function copied(page: Page, shown: Locator, label: string) {
  const button = shown.getByRole("button", { name: label });
  await button.click();
  await expect(button).toHaveText("Copied");
  return page.evaluate<string>("navigator.clipboard.readText()");
}

test("creating an agent shows its client ID and secret once", async ({
  page,
}) => {
  await signIn(page, admin);
  await page.getByRole("link", { name: "Agents" }).click();
  await expect(page.getByRole("heading", { name: "Agents" })).toBeVisible();

  const create = page.getByRole("region", { name: "New agent" });
  await create.getByLabel("Name").fill("Coder");
  await create.getByLabel("Handle").fill("coder");
  await create.getByRole("button", { name: "Create agent" }).click();

  const shown = create.getByRole("status");
  await expect(shown).toContainText(
    "Copy the client secret now. You will not see it again.",
  );
  const clientId = await copied(page, shown, "Copy client ID");
  const clientSecret = await copied(page, shown, "Copy client secret");
  expect(clientSecret).toMatch(/^rss_\w+$/);
  await expect(shown).toContainText(clientId);
  await expect(shown).toContainText(clientSecret);
  await expect(
    page.getByRole("region", { name: "Coder" }).getByText("Owner: Ada Admin"),
  ).toBeVisible();
  await agentApi({ clientId, clientSecret });

  await page.reload();
  await expect(
    page
      .getByRole("region", { name: "Coder" })
      .getByRole("region", { name: "Client ID" }),
  ).toContainText(clientId);
  await expect(
    page.getByRole("region", { name: "New agent" }).getByRole("status"),
  ).toHaveCount(0);
  await expect(page.getByText(clientSecret)).toHaveCount(0);
});

async function agentWithToken(displayName: string) {
  const api = await signedInApi(admin);
  const agent = await api.request(createAgentRoute, {
    body: { handle: displayName.toLowerCase(), displayName },
  });
  return { api, agent, asAgent: await agentApi(agent) };
}

async function rotate(page: Page, section: Locator, revokeTokens: boolean) {
  await section.getByRole("button", { name: "Rotate secret" }).click();
  const dialog = page.getByRole("dialog", { name: "Rotate secret" });
  const revoke = dialog.getByLabel("Revoke issued tokens");
  await expect(revoke).toBeChecked();
  await revoke.setChecked(revokeTokens);
  await dialog.getByRole("button", { name: "Rotate secret" }).click();
  await expect(dialog).toBeHidden();
  const shown = section.getByRole("status");
  await expect(shown).toContainText(
    "Copy the client secret now. You will not see it again.",
  );
  return {
    clientId: await copied(page, shown, "Copy client ID"),
    clientSecret: await copied(page, shown, "Copy client secret"),
  };
}

const revokeButtons = { name: /^Revoke rso_/ };

test("rotating the secret revokes the listed tokens by default and the old secret stops working", async ({
  page,
}) => {
  const { agent, asAgent } = await agentWithToken("Rotor");
  await signIn(page, admin);
  await page.goto("/agents");
  const rotor = page.getByRole("region", { name: "Rotor" });
  const tokens = rotor.getByRole("region", { name: "Access tokens" });
  await expect(tokens.getByRole("button", revokeButtons)).toHaveCount(1);

  const rotated = await rotate(page, rotor, true);
  expect(rotated.clientId).toBe(agent.clientId);
  expect(rotated.clientSecret).toMatch(/^rss_\w+$/);
  expect(rotated.clientSecret).not.toBe(agent.clientSecret);
  await expect(tokens.getByText("No access tokens.")).toBeVisible();
  await expect(asAgent.request(meRoute)).rejects.toMatchObject({
    status: 401,
  });
  await expect(agentApi(agent)).rejects.toThrow("answered 401");
  await agentApi(rotated);
});

test('rotating with "Revoke issued tokens" unchecked keeps the tokens', async ({
  page,
}) => {
  const { agent, asAgent } = await agentWithToken("Keeper");
  await signIn(page, admin);
  await page.goto("/agents");
  const keeper = page.getByRole("region", { name: "Keeper" });

  const rotated = await rotate(page, keeper, false);
  expect(rotated.clientSecret).not.toBe(agent.clientSecret);
  await page.reload();
  await expect(
    page
      .getByRole("region", { name: "Keeper" })
      .getByRole("region", { name: "Access tokens" })
      .getByRole("button", revokeButtons),
  ).toHaveCount(1);
  await asAgent.request(meRoute);
  await expect(agentApi(agent)).rejects.toThrow("answered 401");
});

test("revoking a token removes it from the list and the token stops authenticating", async ({
  page,
}) => {
  const { api, agent, asAgent: first } = await agentWithToken("Revoker");
  const [issued] = await api.requestAll(listAgentTokensRoute, {
    params: { id: agent.id },
  });
  if (!issued) throw new Error("The agent got a token");
  const second = await agentApi(agent);
  await signIn(page, admin);
  await page.goto("/agents");
  const tokens = page
    .getByRole("region", { name: "Revoker" })
    .getByRole("region", { name: "Access tokens" });
  await expect(tokens.getByRole("button", revokeButtons)).toHaveCount(2);

  await tokens
    .getByRole("button", { name: `Revoke ${issued.prefix}`, exact: true })
    .click();
  await expect(tokens.getByRole("button", revokeButtons)).toHaveCount(1);
  await expect(tokens.getByText(issued.prefix)).toHaveCount(0);
  await expect(first.request(meRoute)).rejects.toMatchObject({ status: 401 });
  await second.request(meRoute);
});

const time = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

test("an agent's access token list shows prefix, scopes, created, expires and last used", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const agent = await api.request(createAgentRoute, {
    body: { handle: "lister", displayName: "Lister" },
  });
  await (await agentApi(agent, "read")).request(meRoute);
  await agentApi(agent, "read");
  const listed = await api.requestAll(listAgentTokensRoute, {
    params: { id: agent.id },
  });
  expect(listed.map((token) => token.lastUsedAt === null).sort()).toEqual([
    false,
    true,
  ]);

  await signIn(page, admin);
  await page.goto("/agents");
  const table = page
    .getByRole("region", { name: "Lister" })
    .getByRole("region", { name: "Access tokens" })
    .getByRole("table");
  await expect(table.getByRole("columnheader")).toHaveText([
    "Prefix",
    "Scopes",
    "Created",
    "Expires",
    "Last used",
    "Actions",
  ]);
  const shown = (at: string) => time.format(new Date(at));
  for (const token of listed) {
    await expect(
      table
        .getByRole("row")
        .filter({ hasText: token.prefix })
        .getByRole("cell"),
    ).toHaveText([
      `${token.prefix}…`,
      "read",
      shown(token.createdAt),
      shown(token.expiresAt),
      token.lastUsedAt === null ? "Not yet" : shown(token.lastUsedAt),
      "Revoke",
    ]);
  }
});

test("setting an agent's webhook URL shows its signing secret once", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  await api.request(createAgentRoute, {
    body: { handle: "hooked", displayName: "Hooked" },
  });
  await signIn(page, admin);
  await page.goto("/agents");

  const webhook = page
    .getByRole("region", { name: "Hooked" })
    .getByRole("region", { name: "Webhook" });
  await webhook.getByLabel("Webhook URL").fill("http://127.0.0.1:9/hooked");
  await webhook.getByRole("button", { name: "Save" }).click();
  await expect(webhook.getByRole("status")).toContainText(/whsec_\S+/);

  await page.reload();
  const reloaded = page
    .getByRole("region", { name: "Hooked" })
    .getByRole("region", { name: "Webhook" });
  await expect(reloaded.getByLabel("Webhook URL")).toHaveValue(
    "http://127.0.0.1:9/hooked",
  );
  await expect(reloaded.getByRole("status")).toHaveCount(0);
});

test("a task shows its agent delegate with the agent's owner, and folds runs of progress updates into one row that opens, before and after close", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const me = await api.request(meRoute);
  const [project] = await api.requestAll(listProjectsRoute);
  if (!project) throw new Error("Setup creates a first project");
  const agent = await api.request(createAgentRoute, {
    body: { handle: "planner", displayName: "Planner" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const asAgent = await agentApi(agent);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Plan the export",
      assigneeId: me.id,
      delegateId: agent.id,
      handoffNote: "Plan it.",
    },
  });
  const progress = (body: string) =>
    asAgent.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { type: "agent_progress", body },
    });
  await progress("Reading the spec.");
  await progress("Drafting the plan.");
  await progress("Plan posted.");
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Looks good." },
  });
  await progress("Waiting for review.");

  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(
    page
      .getByRole("region", { name: "Properties" })
      .getByText("Planner · agent of Ada Admin"),
  ).toBeVisible();

  const timeline = page.getByRole("region", { name: "Timeline" });
  const run = timeline.getByText("Planner posted 3 progress updates");
  await expect(run).toBeVisible();
  await expect(
    timeline.getByText("Planner posted a progress update"),
  ).toBeVisible();
  await expect(timeline.getByText("Looks good.")).toBeVisible();
  await expect(timeline.getByText("Drafting the plan.")).toBeHidden();
  await run.click();
  await expect(timeline.getByText("Reading the spec.")).toBeVisible();
  await expect(timeline.getByText("Drafting the plan.")).toBeVisible();
  await expect(timeline.getByText("Plan posted.")).toBeVisible();

  const statuses = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const done = statuses.data.find((status) => status.type === "completed");
  if (!done) throw new Error("A project has a completed status");
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { statusId: done.id },
  });
  await page.reload();
  const closed = page.getByRole("region", { name: "Timeline" });
  await expect(
    closed.getByText("Planner posted 3 progress updates"),
  ).toBeVisible();
  await expect(closed.getByText("Drafting the plan.")).toBeHidden();
  await closed.getByText("Planner posted a progress update").click();
  await expect(closed.getByText("Waiting for review.")).toBeVisible();
});
