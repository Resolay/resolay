import {
  archiveOutcomeRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createProjectRoute,
  getOutcomeRoute,
  removeProjectMemberRoute,
  updateOutcomeRoute,
} from "@resolay/schema";
import { answered, returnToWindow, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";
import { openSettings, openWorkspaceMenu } from "./workspace-menu.ts";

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

test.describe("a delayed project save", () => {
  test.use({ serviceWorkers: "block" });

  test("a saved description clears its draft after leaving the page", async ({
    page,
  }) => {
    const { api, project, path, stored } = await newProject();
    await stopFollowingChanges(page);
    await openSignedIn(page, api, path);
    const save = await holdSave(page, project.id, true);
    const reading = Promise.withResolvers<void>();
    const allowRead = Promise.withResolvers<void>();
    await description(page).fill("Count the pallets.");
    await description(page).blur();
    try {
      await save.arrived;
      const settings = await openSettings(page);
      const person = answered(page, "GET", /\/api\/v1\/me$/);
      await settings.getByRole("link", { name: "Members" }).click();
      expect((await person).ok()).toBe(true);
      await expect(
        page.getByRole("heading", { name: "Members", exact: true }),
      ).toBeVisible();
      expect(await storedTexts(page)).toContain("Count the pallets.");
      await page.route(`**/api/v1/outcomes/${project.id}`, async (route) => {
        reading.resolve();
        await allowRead.promise;
        await route.fallback();
      });
      save.release();
      await reading.promise;
      expect((await stored()).description).toBe("Count the pallets.");
      await expect.poll(() => storedTexts(page)).toBeNull();
    } finally {
      save.release();
      allowRead.resolve();
    }
  });

  test("a failed save leaves a discarded description cleared", async ({
    page,
  }) => {
    const { api, project, team, path } = await newProject();
    const reader = await newReader(api, team);
    const sending = Promise.withResolvers<void>();
    const disconnect = Promise.withResolvers<void>();
    await page.exposeFunction("disconnectProjectSave", () => {
      sending.resolve();
      return disconnect.promise;
    });
    await page.addInitScript((path) => {
      const send = window.fetch;
      const browser: Window & { disconnectProjectSave?(): Promise<void> } =
        window;
      window.fetch = async (input, init) => {
        const request = new Request(input, init);
        if (
          request.method === "PATCH" &&
          new URL(request.url).pathname === path
        ) {
          await browser.disconnectProjectSave?.();
          throw new TypeError("Failed to fetch");
        }
        return send(request);
      };
    }, `/api/v1/outcomes/${project.id}`);
    await openSignedIn(page, reader.api, path);
    await description(page).fill("Count the pallets.");
    await description(page).blur();
    try {
      await sending.promise;
      await api.request(removeProjectMemberRoute, {
        params: { key: team.key, actorId: reader.user.id },
      });
      await returnToWindow(page);
      await expect(
        page.getByRole("heading", { name: "Not found" }),
      ).toBeVisible();
      const draft = page.getByRole("region", { name: "Unsent project text" });
      await expect(draft).toContainText("Count the pallets.");
      await draft.getByRole("button", { name: "Discard changes" }).click();
      expect(await storedTexts(page)).toBeNull();
      const changes = page.waitForRequest(
        /\/api\/v1\/events\?.*changesOnly=true/,
      );
      disconnect.resolve();
      await changes;
      expect(await storedTexts(page)).toBeNull();
      await page.reload();
      await expect(
        page.getByRole("heading", { name: "Not found" }),
      ).toBeVisible();
      await expect(draft).toHaveCount(0);
    } finally {
      disconnect.resolve();
    }
  });
});

for (const result of [
  "save when connected",
  "stay copyable after archive",
  "stay copyable after access is lost",
] as const) {
  test(`drafts survive an offline reload and ${result}`, async ({
    browserName,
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
            })) &&
            !!(await caches.match(
              "/api/v1/view-preferences?viewType=outcomeTasks",
              { cacheName: "resolay-api-2" },
            )),
          project.id,
        ),
      )
      .toBe(true);
    const firefox = browserName === "firefox";
    if (firefox) await context.unrouteAll();
    await setWorkerOffline(context, true);
    await name(page).fill("Winter warehouse");
    await name(page).blur();
    await description(page).fill("Make room for the pallets.");
    await description(page).blur();
    const changeAccess = async () => {
      if (result === "stay copyable after archive")
        await api.request(archiveOutcomeRoute, { params });
      if (reader)
        await api.request(removeProjectMemberRoute, {
          params: { key: team.key, actorId: reader.user.id },
        });
    };
    if (!firefox) await changeAccess();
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
    if (firefox) await changeAccess();
    const reconnect = async () => {
      await setWorkerOffline(context, false);
      if (firefox) {
        await page.waitForFunction(() => navigator.onLine);
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
      }
    };
    if (result === "save when connected") {
      const save = await holdSave(page, project.id);
      const refusal = answered(
        page,
        "PATCH",
        new RegExp(`/api/v1/outcomes/${project.id}$`),
      );
      await reconnect();
      try {
        await save.arrived;
        const saved = await api.request(updateOutcomeRoute, {
          params,
          body: { name: "Winter warehouse" },
        });
        expect(saved?.version).toBe(project.version + 1);
      } finally {
        save.release();
      }
      const first = await refusal;
      expect(first.request().headers()["if-match"]).toBe(
        `"${project.version}"`,
      );
      expect(first.request().postDataJSON()).toEqual({
        name: "Winter warehouse",
      });
      expect(first.status()).toBe(412);
    } else {
      await reconnect();
    }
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
        version: project.version + 2,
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
