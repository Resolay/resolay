import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  createAgentRoute,
  createCommentRoute,
  createTaskRoute,
  listProjectsRoute,
  listStatusesRoute,
  meRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi, signedInApi } from "./api.ts";
import { admin } from "./instance.ts";
import { signIn } from "./sign-in.ts";

async function copied(page: Page, shown: Locator, label: string) {
  const button = shown.getByRole("button", { name: label });
  await button.click();
  await expect(button).toHaveText("Copied");
  return page.evaluate<string>("navigator.clipboard.readText()");
}

test("creating an agent shows its client ID and secret once", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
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
  await expect(page.getByRole("region", { name: "Coder" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "New agent" }).getByRole("status"),
  ).toHaveCount(0);
  await expect(page.getByText(clientSecret)).toHaveCount(0);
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
