import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  createTemplateRoute,
  listStatusesRoute,
  listTasksRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, serviceWorkers: "block", colorScheme: "light" });

async function setup(page: Page) {
  const { api } = await workspace();
  const tag = randomBytes(3).toString("hex");
  const key = `R${tag.toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: "Print studio" },
  });
  const reader = await newReader(api, team, "Studio editor");
  const agent = await api.request(createAgentRoute, {
    body: { displayName: `Proofreader ${tag}`, handle: `proof-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key, actorId: agent.id },
    body: { role: "member" },
  });
  await signIn(page, reader.credentials);
  const dialog = page.getByRole("dialog", { name: "New task" });
  const compose = async (search = "") => {
    await page.goto(`/teams/${key}${search}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.keyboard.press("c");
    await expect(dialog).toBeVisible();
  };
  return {
    api,
    team,
    reader,
    agent,
    dialog,
    compose,
    owner: propertyChip(dialog, "Assignee"),
    delegate: dialog.getByRole("combobox", { name: "Delegate" }),
  };
}

test("Create sends the draft label when the team labels cannot load", async ({
  page,
}) => {
  const { api, team, compose, dialog } = await setup(page);
  const label = await api.request(createLabelRoute, {
    body: { projectId: team.id, name: "Proofs", color: "#e5484d" },
  });
  await compose();
  await dialog.getByRole("textbox", { name: "Title" }).fill("Review the cover");
  const labels = dialog.getByRole("button", { name: /^Labels/ });
  await labels.click();
  await page.getByRole("menuitemcheckbox", { name: label.name }).click();
  await page.keyboard.press("Escape");
  await expect(labels).toContainText(label.name);
  await page.route(
    (url) =>
      url.pathname === "/api/v1/labels" &&
      url.searchParams.get("project") === team.key,
    (route) => route.fulfill({ status: 503 }),
  );
  await compose();
  await expect(dialog.getByRole("button", { name: "Retry" })).toBeVisible();
  const request = page.waitForRequest(
    (r) =>
      r.method() === "POST" && new URL(r.url()).pathname === "/api/v1/tasks",
  );
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  expect((await request).postDataJSON().labelIds).toEqual([label.id]);
});

test("delegation keeps the writer and agent through reload and Create more", async ({
  page,
}) => {
  const { compose, dialog, delegate, owner, agent, reader, team, api } =
    await setup(page);
  await api.request(createTemplateRoute, {
    body: {
      teamId: team.id,
      name: "Page check",
      title: "Check page numbers",
      description: "Review the print proof.",
    },
  });
  await compose();
  await expect(delegate).toBeVisible();
  await dialog.getByRole("button", { name: "Template", exact: true }).click();
  await page.getByRole("menuitem", { name: "Page check" }).click();
  await expect(delegate.locator("option:checked")).toHaveText("Delegate to…");
  await delegate.selectOption(agent.id);
  await expect(owner).toContainText(reader.user.displayName);
  const title = dialog.getByRole("textbox", { name: "Title" });
  await expect(title).toHaveValue("Check page numbers");
  await compose();
  await expect(delegate).toHaveValue(agent.id);
  await expect(title).toHaveValue("Check page numbers");
  await expect
    .soft(delegate.locator("option:checked"))
    .toHaveText(`Delegate: ${agent.displayName}`);
  await expect(
    dialog.getByRole("textbox", { name: "Description" }),
  ).toContainText("Review the print proof.");
  await dialog.getByRole("button", { name: "Create more" }).click();
  await expect(title).toHaveValue("");
  await expect(delegate).toHaveValue(agent.id);
  await expect(owner).toContainText(reader.user.displayName);
  const tasks = await reader.api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  expect(tasks).toMatchObject([
    { assigneeId: reader.user.id, delegateId: agent.id },
  ]);
});

test("a single agent holder starts a delegated task and warns about excluded tasks", async ({
  page,
}) => {
  const { compose, agent, delegate, owner, reader, dialog } = await setup(page);
  await compose(`?holder=${agent.id}&assignee=none`);
  await expect(owner).toContainText(reader.user.displayName);
  await expect(delegate).toHaveValue(agent.id);
  await expect(dialog.getByText(/will not appear/)).toBeVisible();
  await chooseFromChip(owner, "No assignee");
  await expect(owner).toContainText("No assignee");
  await expect(dialog.getByText(/will not appear/)).toHaveCount(0);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Delegate only");
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  const tasks = await reader.api.requestAll(listTasksRoute, {
    query: { delegate: agent.id },
  });
  expect(tasks).toMatchObject([{ assigneeId: null, delegateId: agent.id }]);
});

test("an assignee change clears the same delegate permanently", async ({
  page,
}) => {
  const { compose, delegate, agent, owner, reader } = await setup(page);
  await compose();
  await delegate.selectOption(agent.id);
  await chooseFromChip(owner, agent.displayName);
  await expect(delegate).toHaveValue("");
  await chooseFromChip(owner, reader.user.displayName);
  await expect(delegate).toHaveValue("");
});

test("a draft loses a former delegate in the fields, list warning and request", async ({
  page,
}) => {
  const { compose, delegate, agent, dialog, team, api, reader } =
    await setup(page);
  const filter = `?holder=${agent.id}`;
  await compose(filter);
  await expect(delegate).toHaveValue(agent.id);
  await dialog
    .getByRole("textbox", { name: "Title" })
    .fill("Check the print run");
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
  });
  await compose(filter);
  await expect(delegate).toHaveValue("");
  await expect(dialog.getByText(/will not appear/)).toBeVisible();
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  expect(
    await reader.api.requestAll(listTasksRoute, {
      query: { project: team.key },
    }),
  ).toMatchObject([{ delegateId: null }]);
});

test("Create more carries the owner to another team and warns about the original list", async ({
  page,
}) => {
  const { compose, owner, reader, team, api, dialog } = await setup(page);
  const other = await api.request(createProjectRoute, {
    body: { key: `B${team.key}`, name: "Binding" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: other.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  await compose("?holder=me");
  const title = dialog.getByRole("textbox", { name: "Title" });
  await title.fill("Prepare the proofs");
  await dialog.getByRole("button", { name: "Create more" }).click();
  await expect(title).toHaveValue("");
  await dialog.getByRole("combobox", { name: "Team" }).selectOption(other.id);
  await expect.soft(owner).toContainText(reader.user.displayName);
  await expect(dialog.getByText(/will not appear/)).toBeVisible();
});

test("a single person holder starts as assignee", async ({ page }) => {
  const { compose, reader, owner } = await setup(page);
  await compose("?holder=me");
  await expect(owner).toContainText(reader.user.displayName);
});

test("mention suggestions put word prefixes first", async ({ page }) => {
  const { compose, dialog, api, team } = await setup(page);
  await page.addInitScript(() =>
    Object.defineProperty(RegExp, "escape", { value: undefined }),
  );
  await newReader(api, team, "Amber Winter");
  await newReader(api, team, "North Terrace");
  await compose();
  await dialog.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.type("@ter");
  const menu = page.getByRole("listbox", { name: "Mentions" });
  await expect(menu.getByRole("option").first()).toContainText("North Terrace");
});

for (const mine of [false, true])
  test(`Recently finished leads with closed groups in ${mine ? "My tasks" : "a team"}`, async ({
    page,
  }) => {
    const { api, team, reader } = await setup(page);
    const { data: statuses } = await api.request(listStatusesRoute, {
      params: { key: team.key },
    });
    for (const title of ["Backlog", "Done"]) {
      const status = statuses.find((s) => s.name === title);
      if (!status) throw new Error(title);
      await api.request(createTaskRoute, {
        body: {
          projectId: team.id,
          title: `${title} sample`,
          assigneeId: reader.user.id,
          statusId: status.id,
        },
      });
    }
    await page.goto(mine ? "/my-tasks/assigned" : `/teams/${team.key}`);
    const rows = page.locator("main a[data-row]");
    await expect(rows.first()).toHaveText("Backlog sample");
    const order = async (name: string) => {
      await page.getByRole("button", { name: "Display options" }).click();
      await page
        .getByRole("group", { name: "Ordering" })
        .getByRole("menuitemradio", { name, exact: true })
        .click();
      await page.keyboard.press("Escape");
    };
    await order("Recently finished");
    await expect(rows).toHaveText(["Done sample", "Backlog sample"]);
    if (mine) {
      await page.getByRole("button", { name: "Display options" }).click();
      const completed = page.getByRole("group", { name: "Completed tasks" });
      await expect
        .soft(completed.getByRole("menuitemradio", { name: "All" }))
        .toBeChecked();
      await completed.getByRole("menuitemradio", { name: "None" }).click();
      await page.keyboard.press("Escape");
      await expect(rows).toHaveText(["Backlog sample"]);
    }
    await order("Priority");
  });

test("agent links open a persistent view of one agent", async ({ page }) => {
  const { api, team, agent } = await setup(page);
  await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Review type sizes",
      assigneeId: agent.id,
    },
  });
  const other = await api.request(createAgentRoute, {
    body: {
      displayName: `Copy editor ${team.key}`,
      handle: `copy-${team.key.toLowerCase()}`,
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: other.id },
    body: { role: "member" },
  });
  await api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Read the index", assigneeId: other.id },
  });
  await page.goto("/agents");
  await expect(
    page.locator("main a[data-row]").filter({ hasText: "Read the index" }),
  ).toBeVisible();
  const otherLink = page.getByRole("link", {
    name: other.displayName,
    exact: true,
  });
  await expect(otherLink).toBeVisible();
  const link = page
    .getByRole("main")
    .getByRole("link", { name: agent.displayName });
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(/agents\?agent=/);
  await page.reload();
  await expect(
    page.getByRole("heading", { level: 1, name: agent.displayName }),
  ).toBeVisible();
  await expect(page.locator("main a[data-row]")).toHaveText([
    "Review type sizes",
  ]);
  await expect(otherLink).toHaveCount(0);
  await page.getByRole("link", { name: "All agents" }).click();
  await expect(page).toHaveURL(/\/agents$/);
});

test("an unavailable agent has a way back", async ({ page }) => {
  const { reader } = await setup(page);
  await page.goto(`/agents?agent=${reader.user.id}`);
  await expect(page.getByText("Agent not found")).toBeVisible();
  await page.getByRole("link", { name: "All agents" }).click();
  await expect(page).toHaveURL(/\/agents$/);
});
