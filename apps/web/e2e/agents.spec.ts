import { expect, test } from "@playwright/test";
import {
  createAgentRoute,
  createAgentTokenRoute,
  createCommentRoute,
  createTaskRoute,
  listProjectsRoute,
  listStatusesRoute,
  meRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { signedInApi } from "./api.ts";
import { admin, serverUrl } from "./instance.ts";
import { signIn } from "./sign-in.ts";

test("the owner creates an agent, issues and revokes its token, and sets its webhook URL, seeing each secret once", async ({
  page,
}) => {
  await signIn(page, admin);
  await page.getByRole("link", { name: "Agents" }).click();
  await expect(page.getByRole("heading", { name: "Agents" })).toBeVisible();

  const create = page.getByRole("region", { name: "New agent" });
  await create.getByLabel("Name").fill("Coder");
  await create.getByLabel("Handle").fill("coder");
  await create.getByRole("button", { name: "Create agent" }).click();

  const coder = page.getByRole("region", { name: "Coder" });
  await expect(coder.getByText("Owner: Ada Admin")).toBeVisible();

  const tokens = coder.getByRole("region", { name: "Tokens" });
  await tokens.getByLabel("Token name").fill("ci");
  await tokens.getByRole("button", { name: "Issue token" }).click();
  await expect(tokens.getByRole("status")).toContainText(/rsa_\w+/);
  await expect(
    tokens.getByText("read, tasks:write, comments:write"),
  ).toBeVisible();
  await tokens.getByRole("button", { name: "Revoke ci" }).click();
  await expect(tokens.getByText("No tokens.")).toBeVisible();

  const webhook = coder.getByRole("region", { name: "Webhook" });
  await webhook.getByLabel("Webhook URL").fill("http://127.0.0.1:9/coder");
  await webhook.getByRole("button", { name: "Save" }).click();
  await expect(webhook.getByRole("status")).toContainText(/whsec_\S+/);

  await page.reload();
  const reloaded = page
    .getByRole("region", { name: "Coder" })
    .getByRole("region", { name: "Webhook" });
  await expect(reloaded.getByLabel("Webhook URL")).toHaveValue(
    "http://127.0.0.1:9/coder",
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
  const token = await api.request(createAgentTokenRoute, {
    params: { id: agent.id },
    body: { name: "e2e", scopes: ["read", "tasks:write", "comments:write"] },
  });
  const asAgent = createClient({
    baseUrl: serverUrl.origin,
    token: token.secret,
  });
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
