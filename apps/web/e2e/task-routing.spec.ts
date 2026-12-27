import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  createTemplateRoute,
  listStatusesRoute,
  listTasksRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { propertyChip } from "./property-chips.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, serviceWorkers: "block", colorScheme: "light" });

async function capture(page: Page, name: string) {
  if (!process.env.CAPTURE_DIR) return;
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.screenshot({
      path: `${process.env.CAPTURE_DIR}/${name}-${width}.png`,
      animations: "disabled",
    });
  }
}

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
  await capture(page, "delegate");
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
  await capture(page, "filters");
  await delegate.selectOption("");
  await expect(owner).toContainText("No assignee");
});

test("a single person holder starts as assignee", async ({ page }) => {
  const { compose, reader, owner } = await setup(page);
  await compose("?holder=me");
  await expect(owner).toContainText(reader.user.displayName);
});

test("mention suggestions put word prefixes first", async ({ page }) => {
  const { compose, dialog, api, team } = await setup(page);
  await newReader(api, team, "Amber Winter");
  await newReader(api, team, "North Terrace");
  await compose();
  await dialog.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.type("@ter");
  const menu = page.getByRole("listbox", { name: "Mentions" });
  await expect(menu.getByRole("option").first()).toContainText("North Terrace");
  await capture(page, "mentions");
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
    await capture(page, mine ? "my-tasks" : "team");
    await order("Priority");
    if (mine) await expect(rows).toHaveText(["Backlog sample"]);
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
  await page.goto("/agents");
  const idle = page.getByRole("link", { name: other.displayName, exact: true });
  await expect(idle).toBeVisible();
  const link = page
    .getByRole("main")
    .getByRole("link", { name: agent.displayName });
  await expect(link).toBeVisible();
  await capture(page, "agents");
  await link.click();
  await expect(page).toHaveURL(/agents\?agent=/);
  await page.reload();
  await expect(
    page.getByRole("heading", { level: 1, name: agent.displayName }),
  ).toBeVisible();
  await expect(page.locator("main a[data-row]")).toHaveText([
    "Review type sizes",
  ]);
  await expect(idle).toHaveCount(0);
  await capture(page, "agent");
  await page.getByRole("link", { name: "All agents" }).click();
  await expect(page).toHaveURL(/\/agents$/);
});
