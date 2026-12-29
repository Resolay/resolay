import {
  archiveOutcomeRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createProjectRoute,
  getOutcomeRoute,
  removeProjectMemberRoute,
  updateOutcomeRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const name = (page: Page) =>
  page.getByRole("textbox", { name: "Project name" });
const description = (page: Page) =>
  page.getByRole("textbox", { name: "Description" });
const storedTexts = (page: Page) =>
  page.evaluate(() => sessionStorage.getItem("resolay-unsent-texts"));

async function newProject() {
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, {
    body: { key: `E${uniqueSuffix().toUpperCase()}`, name: "Workshop" },
  });
  const project = await api.request(createOutcomeRoute, {
    body: {
      leadTeamId: team.id,
      name: "Prepare the regional distribution center for the winter shipment",
      description: "Check the inventory.",
    },
  });
  const params = { id: project.id };
  const path = `/project/${project.id}`;
  const stored = () => api.request(getOutcomeRoute, { params });
  return { api, project, team, params, path, stored };
}

async function holdSave(page: Page, id: string, holdAnswer = false) {
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let first = true;
  await page.route(`**/api/v1/outcomes/${id}`, async (route) => {
    if (route.request().method() === "PATCH" && first) {
      first = false;
      const answer = holdAnswer
        ? await fetchFromItsOwnAddress(route, page.context())
        : undefined;
      arrived.resolve();
      await held.promise;
      if (answer) return route.fulfill({ response: answer });
    }
    await route.fallback();
  });
  return { arrived: arrived.promise, release: held.resolve };
}

test.describe("two people editing one project", () => {
  test.use({ serviceWorkers: "block" });

  for (const field of ["name", "description"] as const) {
    test(`an overlapping state edit lets the ${field} save`, async ({
      page,
      browser,
    }) => {
      const { api, project, team, path, stored } = await newProject();
      const reader = await newReader(api, team);
      const elsewhere = await browser.newContext({ serviceWorkers: "block" });
      try {
        const teammate = await elsewhere.newPage();
        await stopFollowingChanges(page);
        await openSignedIn(page, reader.api, path);
        await openSignedIn(teammate, api, path);
        const save = await holdSave(teammate, project.id, true);
        const input = field === "name" ? name(page) : description(page);
        await input.fill("Prepare the shipment.");
        try {
          await teammate
            .getByRole("button", { name: "State: Backlog" })
            .click();
          await teammate.getByRole("menuitem", { name: "Planned" }).click();
          await save.arrived;
          await input.blur();
          await expect.poll(stored).toMatchObject({
            state: "planned",
            [field]: "Prepare the shipment.",
          });
        } finally {
          save.release();
        }
        await expect(
          teammate.getByRole("button", { name: "State: Planned" }),
        ).toBeVisible();
      } finally {
        await elsewhere.close();
      }
    });
  }

  test("choosing which description to keep considers only the text shown", async ({
    page,
    browser,
  }) => {
    const { api, project, team, path, stored } = await newProject();
    const reader = await newReader(api, team);
    const elsewhere = await browser.newContext({ serviceWorkers: "block" });
    try {
      const teammate = await elsewhere.newPage();
      await stopFollowingChanges(page);
      await openSignedIn(page, reader.api, path);
      await openSignedIn(teammate, api, path);
      const write = async (text: string) => {
        await description(teammate).fill(text);
        await description(teammate).blur();
        await expect.poll(stored).toMatchObject({ description: text });
      };
      const save = await holdSave(page, project.id);
      await description(page).fill("Count the pallets.");
      await description(page).blur();
      try {
        await save.arrived;
        await write("Label the crates.");
      } finally {
        save.release();
      }
      const newer = page
        .getByRole("alert")
        .filter({ hasText: "The newer version" });
      await expect(newer).toContainText("Label the crates.");
      await expect(description(page)).toHaveText("Count the pallets.");
      await write("Move the crates to the dock.");
      await newer.getByRole("button", { name: "Keep my version" }).click();
      await expect(newer).toContainText("Move the crates to the dock.");
      expect((await stored()).description).toBe("Move the crates to the dock.");
      await newer.getByRole("button", { name: "Keep my version" }).click();
      await expect
        .poll(stored)
        .toMatchObject({ description: "Count the pallets." });
      await expect(newer).toHaveCount(0);
      await expect.poll(() => storedTexts(teammate)).toBeNull();
      await teammate.reload();
      await expect(description(teammate)).toHaveText("Count the pallets.");
      await description(page).fill("Leave the pallets outside.");
      await write("Store the pallets inside.");
      await description(page).blur();
      await expect(newer).toContainText("Store the pallets inside.");
      await newer
        .getByRole("button", { name: "Use the newer version" })
        .click();
      await expect(description(page)).toHaveText("Store the pallets inside.");
      await page.reload();
      await expect(description(page)).toHaveText("Store the pallets inside.");
    } finally {
      await elsewhere.close();
    }
  });
});

for (const result of [
  "save when connected",
  "stay copyable after archive",
  "stay copyable after access is lost",
] as const) {
  test(`drafts survive an offline reload and ${result}`, async ({
    context,
    page,
  }) => {
    const { api, project, team, params, path, stored } = await newProject();
    const reader =
      result === "stay copyable after access is lost"
        ? await newReader(api, team)
        : undefined;
    await openSignedIn(page, reader?.api ?? api);
    await expect
      .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller))
      .toBe(true);
    await page.goto(path);
    await expect(name(page)).toHaveValue(project.name);
    await expect(description(page)).toHaveText(project.description);
    await expect
      .poll(() =>
        page.evaluate(
          async (id) =>
            !!(await caches.match(`/api/v1/outcomes/${id}`, {
              cacheName: "resolay-api-2",
            })),
          project.id,
        ),
      )
      .toBe(true);
    await setWorkerOffline(context, true);
    await name(page).fill("Winter warehouse");
    await name(page).blur();
    await description(page).fill("Make room for the pallets.");
    await description(page).blur();
    if (result === "stay copyable after archive")
      await api.request(archiveOutcomeRoute, { params });
    if (reader)
      await api.request(removeProjectMemberRoute, {
        params: { key: team.key, actorId: reader.user.id },
      });
    await page.addInitScript(() => {
      const observer = new MutationObserver(() => {
        if (document.querySelector('[aria-label="Unsent project text"]'))
          document.documentElement.dataset.draftsFlashed = "true";
      });
      observer.observe(document, { subtree: true, childList: true });
    });
    await page.reload();
    const drafts = page.getByRole("region", { name: "Unsent project text" });
    await expect(name(page)).toHaveValue("Winter warehouse");
    await expect(description(page)).toHaveText("Make room for the pallets.");
    await expect(drafts).toHaveCount(0);
    await expect(page.locator("html")).not.toHaveAttribute(
      "data-drafts-flashed",
    );
    await setWorkerOffline(context, false);
    if (reader) {
      await expect(
        page.getByRole("heading", { name: "Not found" }),
      ).toBeVisible();
      await expect(drafts).toContainText("Winter warehouse");
      await expect(drafts).toContainText("Make room for the pallets.");
      await drafts.getByRole("button", { name: "Discard changes" }).click();
      await expect(drafts).toHaveCount(0);
      await page.reload();
      await expect(
        page.getByRole("heading", { name: "Not found" }),
      ).toBeVisible();
      await expect(drafts).toHaveCount(0);
    } else if (result === "stay copyable after archive") {
      await expect(
        page.getByRole("button", { name: "Project actions" }),
      ).toBeEnabled();
      await expect(name(page)).toHaveValue("Winter warehouse");
      await expect(description(page)).toHaveText("Make room for the pallets.");
      await expect(name(page)).not.toBeEditable();
      await expect(description(page)).toHaveAttribute(
        "contenteditable",
        "false",
      );
      await page.getByRole("button", { name: "Discard name draft" }).click();
      await page
        .getByRole("button", { name: "Discard description draft" })
        .click();
      await expect(drafts).toHaveCount(0);
      await page.reload();
      await expect(name(page)).toHaveValue(project.name);
      await expect(drafts).toHaveCount(0);
    } else {
      await expect.poll(stored).toMatchObject({
        name: "Winter warehouse",
        description: "Make room for the pallets.",
      });
      await expect.poll(() => storedTexts(page)).toBeNull();
      await api.request(updateOutcomeRoute, {
        params,
        body: { name: "Warehouse ready", description: "The pallets arrived." },
      });
      await page.reload();
      await expect(name(page)).toHaveValue("Warehouse ready");
      await expect(description(page)).toHaveText("The pallets arrived.");
    }
  });
}

test("signing out removes a draft even when the same person returns", async ({
  page,
}) => {
  const { api, project, team, path } = await newProject();
  const reader = await newReader(api, team);
  await openSignedIn(page, reader.api, path);
  await page.route(`**/api/v1/outcomes/${project.id}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 500 })
      : route.fallback(),
  );
  const retry = page.getByRole("button", { name: "Retry save" });
  await name(page).fill("Name for this account");
  await name(page).blur();
  await expect(retry).toHaveCount(1);
  await description(page).fill("Text for this account.");
  await description(page).blur();
  await expect(retry).toHaveCount(2);
  await page.reload();
  await expect(name(page)).toHaveValue("Name for this account");
  await expect(description(page)).toHaveText("Text for this account.");
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/sign-in/);
  await signIn(page, reader.credentials);
  await page.goto(path);
  await expect(name(page)).toHaveValue(project.name);
  await expect(description(page)).toHaveText(project.description);
});

test("the full project name wraps on a 390 px phone", async ({ page }) => {
  const { api, project, path } = await newProject();
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, api, path);
  await expect(name(page)).toHaveValue(project.name);
  const field = await name(page).evaluate((element) => ({
    height: element.clientHeight,
    width: element.clientWidth,
    contentWidth: element.scrollWidth,
    line: parseFloat(getComputedStyle(element).lineHeight),
  }));
  expect(field.height).toBeGreaterThan(field.line);
  expect(field.contentWidth).toBeLessThanOrEqual(field.width);
});

test("Write update starts with the latest health when there is an update", async ({
  page,
}) => {
  const { api, params, path } = await newProject();
  await openSignedIn(page, api, path);
  await expect(page.getByText("No updates yet.")).toBeVisible();
  const write = page.getByRole("button", { name: "Write update" });
  const dialog = page.getByRole("dialog", { name: "Write update" });
  await write.click();
  await expect(dialog.getByLabel("Health")).toHaveValue("");
  await page.keyboard.press("Escape");
  await api.request(createOutcomeUpdateRoute, {
    params,
    body: { body: "Waiting for supplies.", health: "atRisk" },
  });
  await page.reload();
  await expect(page.getByText("Waiting for supplies.")).toBeVisible();
  await write.click();
  await expect(dialog.getByLabel("Health")).toHaveValue("atRisk");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
