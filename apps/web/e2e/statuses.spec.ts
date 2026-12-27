import {
  createProjectRoute,
  createTaskRoute,
  getProjectRoute,
  listStatusesRoute,
  type Project,
  type StatusType,
  updateProjectRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { signedInApi } from "./api.ts";
import { admin, uniqueSuffix } from "./instance.ts";
import { resizeApp } from "./layout.ts";
import { signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";

async function newProject(api: Client): Promise<Project> {
  const key = `S${uniqueSuffix().toUpperCase()}`;
  return api.request(createProjectRoute, {
    body: { key, name: `Statuses ${key}` },
  });
}

function rowOf(page: Page, title: string) {
  return page
    .getByRole("main")
    .getByRole("listitem")
    .filter({ hasText: title });
}

test("each default status shows the shape of its type in its stored color, Done is green, and a canceled task's title is muted and struck through", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const project = await newProject(api);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  let canceledId = "";
  for (const status of statuses) {
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `Task in ${status.name}`,
        statusId: status.id,
      },
    });
    if (status.name === "Canceled") canceledId = task.identifier;
  }

  await signIn(page, admin);
  await page.goto(`/teams/${project.key}`);

  const shapes: Record<string, StatusType> = {
    Backlog: "backlog",
    Todo: "unstarted",
    "In Progress": "started",
    Done: "completed",
    Canceled: "canceled",
  };
  for (const [name, type] of Object.entries(shapes)) {
    const shape = rowOf(page, `Task in ${name}`).locator("[data-status-type]");
    await expect(shape).toHaveAttribute("data-status-type", type);
    await expect(shape).toHaveAttribute("aria-hidden", "true");
  }
  await expect(
    rowOf(page, "Task in Done").locator("[data-status-type]"),
  ).toHaveCSS("color", "rgb(46, 158, 82)");

  const canceled = rowOf(page, "Task in Canceled");
  const canceledTitle = canceled.getByText("Task in Canceled", { exact: true });
  await expect(canceledTitle).toHaveCSS("text-decoration-line", "line-through");
  const muted = await canceled
    .getByText(canceledId, { exact: true })
    .evaluate(
      (identifier) =>
        identifier.ownerDocument.defaultView?.getComputedStyle(identifier)
          .color ?? "",
    );
  await expect(canceledTitle).toHaveCSS("color", muted);
  await expect(
    rowOf(page, "Task in Done").getByText("Task in Done", { exact: true }),
  ).toHaveCSS("text-decoration-line", "none");
});

test("the Add status color starts at the default color of the chosen type and follows the type until a color is picked", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const project = await newProject(api);
  await signIn(page, admin);
  await page.goto(`/teams/${project.key}/settings`);

  const type = page.getByLabel("Type", { exact: true });
  const color = page.getByLabel("Color", { exact: true });
  const addStatus = page.locator("form").filter({ has: type });
  await expect(type).toHaveValue("started");
  await expect(color).toHaveValue("#ad8100");
  await type.selectOption("completed");
  await expect(color).toHaveValue("#2e9e52");
  await type.selectOption("backlog");
  await expect(color).toHaveValue("#82868e");

  await color.fill("#0e7397");
  await type.selectOption("completed");
  await expect(color).toHaveValue("#0e7397");

  await addStatus.getByLabel("New status", { exact: true }).fill("Shipped");
  await addStatus.getByRole("button", { name: "Add", exact: true }).click();
  const added = page
    .getByRole("listitem")
    .filter({ hasText: "Shipped" })
    .locator("[data-status-type]");
  await expect(added).toHaveAttribute("data-status-type", "completed");
  await expect(added).toHaveCSS("color", "rgb(14, 115, 151)");
  await expect(type).toHaveValue("started");
  await expect(color).toHaveValue("#ad8100");
});

test("a team owner chooses the status for each stage of a pull request with the keyboard, and the choice is there after a reload", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const project = await newProject(api);
  await signIn(page, admin);
  await page.goto(`/teams/${project.key}/settings#pull-requests`);
  const section = page.getByRole("region", { name: "Pull requests" });
  const shown = async () =>
    Promise.all(
      ["Draft", "Opened", "In review", "Merged"].map((stage) =>
        section
          .getByRole("combobox", { name: stage })
          .locator("option:checked")
          .textContent(),
      ),
    );
  await expect(section).toBeVisible();
  expect(await shown()).toEqual([
    "No change",
    "In Progress",
    "Use Opened status (In Progress)",
    "Done",
  ]);

  const merged = section.getByRole("combobox", { name: "Merged" });
  await merged.focus();
  await page.keyboard.press("Home");
  await expect(merged.locator("option:checked")).toHaveText("No change");
  await section
    .getByRole("combobox", { name: "Draft" })
    .selectOption({ label: "Todo" });
  await expect
    .poll(async () => {
      const params = { key: project.key };
      const saved = await api.request(getProjectRoute, { params });
      const { draft, merged } = saved.pullRequestStatuses ?? {};
      return [draft === undefined, draft === null, merged];
    })
    .toEqual([false, false, null]);
  await page.reload();
  await expect(section).toBeVisible();
  expect(await shown()).toEqual([
    "Todo",
    "In Progress",
    "Use Opened status (In Progress)",
    "No change",
  ]);

  await api.request(updateProjectRoute, {
    params: { key: project.key },
    body: { pullRequestStatuses: { opened: null } },
  });
  await page.reload();
  await expect(section).toBeVisible();
  expect(await shown()).toEqual([
    "Todo",
    "Use Draft status (Todo)",
    "Use Draft status (Todo)",
    "No change",
  ]);
});

test.describe("default branch setting", () => {
  test.use({ serviceWorkers: "block", colorScheme: "light" });

  test("wraps at 390 px, saves with Space and restores the saved value on error", async ({
    page,
  }) => {
    const api = await signedInApi(admin);
    const { key } = await newProject(api);
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, admin);
    await page.goto(`/teams/${key}/settings#pull-requests`);
    const section = page.getByRole("region", { name: "Pull requests" });
    const rule = section.getByRole("checkbox", {
      name: "Only merges into the default branch",
    });
    await expect(rule).not.toBeChecked();
    await expect(rule).toHaveAccessibleDescription(/closing pull request/);
    await section.getByRole("combobox", { name: "Merged" }).focus();
    await page.keyboard.press("Tab");
    await expect(rule).toBeFocused();
    await page.keyboard.press("Space");
    await expect(rule).toBeChecked();
    await page.reload();
    await expect(rule).toBeChecked();
    for (const width of [1280, 390]) {
      await resizeApp(page, { width, height: 844 });
      await section.scrollIntoViewIfNeeded();
      expect(
        await section.evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
      await expect(rule).toBeInViewport();
    }
    await page.route(`**/api/v1/projects/${key}`, (route) =>
      route.fulfill({ status: 403 }),
    );
    await rule.press("Space");
    await expect(section.getByRole("alert")).toBeVisible();
    await expect(rule).toBeChecked();
  });

  test("hides the checkbox when the server omits the option", async ({
    page,
  }) => {
    const api = await signedInApi(admin);
    const { key } = await newProject(api);
    await page.route(
      (url) => url.pathname === "/api/v1/projects",
      async (route) => {
        const response = await fetchFromItsOwnAddress(route, page.context());
        const json = await response.json();
        for (const team of json.data) delete team.mergedDefaultOnly;
        await route.fulfill({ response, json });
      },
    );
    await signIn(page, admin);
    await page.goto(`/teams/${key}/settings#pull-requests`);
    const section = page.getByRole("region", { name: "Pull requests" });
    await expect(
      section.getByRole("combobox", { name: "Merged" }),
    ).toBeVisible();
    await expect(section.getByRole("checkbox")).toHaveCount(0);
  });
});
