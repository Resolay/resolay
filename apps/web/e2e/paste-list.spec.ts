import {
  createLabelRoute,
  createProjectRoute,
  listTasksRoute,
  type Project,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { expectFocusOn } from "./focus.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import { installApiSession } from "./sign-in.ts";
import {
  expect,
  fetchFromItsOwnAddress,
  type Locator,
  type Page,
  test,
} from "./test.ts";

async function newProject(api: Client, name: string): Promise<Project> {
  const key = `L${uniqueSuffix().toUpperCase()}`;
  return api.request(createProjectRoute, {
    body: { key, name: `${name} ${key}` },
  });
}

function composer(page: Page): Locator {
  return page.getByRole("dialog", { name: "New task" });
}

async function visit(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

async function pasteInto(locator: Locator, text: string) {
  await locator.focus();
  await locator.evaluate((el, value) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", value);
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, text);
}

test("pasting lines offers creating multiple tasks, typing or undo clears the offer, and Use one title returns", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "PasteTeam");
  const reader = await newReader(api, team);
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}`);

  await page.keyboard.press("c");
  const dialog = composer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });

  await pasteInto(title, "First idea\nSecond idea\nThird idea");
  await expect(title).toHaveValue("First idea Second idea Third idea");
  await expect(dialog.getByText("3 lines pasted.")).toBeVisible();
  const offer = dialog.getByRole("button", {
    name: "Create 3 tasks",
    exact: true,
  });
  await expect(offer).toBeVisible();

  await page.keyboard.press("Control+z");
  await expect(title).toHaveValue("");
  await expect(dialog.getByText("3 lines pasted.")).toHaveCount(0);

  await pasteInto(title, "Alpha\nBeta");
  await expect(dialog.getByText("2 lines pasted.")).toBeVisible();
  await title.pressSequentially("!");
  await expect(dialog.getByText("2 lines pasted.")).toHaveCount(0);

  await title.fill("");
  await pasteInto(
    title,
    "- Check logs\n* Update docs\n• Notify team\n1. Run check\n2) Ship build\n[ ] Verify metrics\n[x] Close loop",
  );
  await expect(dialog.getByText("7 lines pasted.")).toBeVisible();
  await dialog
    .getByRole("button", { name: "Create 7 tasks", exact: true })
    .click();

  await expect(dialog.getByRole("button", { name: "Create more" })).toHaveCount(
    0,
  );
  await expect(
    dialog.getByRole("textbox", { name: "Task 1 title" }),
  ).toHaveValue("Check logs");
  await expect(
    dialog.getByRole("textbox", { name: "Task 7 title" }),
  ).toHaveValue("Close loop");
  await expect(
    dialog.getByText(
      "The team, description, and fields below apply to every task.",
    ),
  ).toBeVisible();

  await dialog.getByRole("button", { name: "Remove Close loop" }).click();
  await expect(
    dialog.getByRole("button", { name: "Create 6 tasks", exact: true }),
  ).toBeVisible();

  await dialog.getByRole("button", { name: "Use one title" }).click();
  await expect(title).toHaveValue(
    "Check logs Update docs Notify team Run check Ship build Verify metrics",
  );
  await expect(
    dialog.getByRole("button", { name: "Create more" }),
  ).toBeVisible();
});

test("refuses over 50 lines and over-long titles before sending anything", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "LimitTeam");
  const reader = await newReader(api, team);
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}`);

  let posts = 0;
  await page.route("**/api/v1/tasks", (route) => {
    if (route.request().method() === "POST") posts += 1;
    return route.fallback();
  });

  await page.keyboard.press("c");
  const dialog = composer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });

  const fiftyOne = Array.from({ length: 51 }, (_, i) => `Idea ${i + 1}`).join(
    "\n",
  );
  await pasteInto(title, fiftyOne);
  await dialog
    .getByRole("button", { name: "Create 51 tasks", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Create 51 tasks", exact: true })
    .click();
  await expect(
    dialog.getByText("Create at most 50 tasks at once."),
  ).toBeVisible();
  expect(posts).toBe(0);

  await dialog.getByRole("button", { name: "Discard" }).click();
  await page.keyboard.press("c");
  await pasteInto(title, `Short title\n${"x".repeat(501)}`);
  await dialog
    .getByRole("button", { name: "Create 2 tasks", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "Create 2 tasks", exact: true })
    .click();
  await expect(dialog.getByText(/longer than 500 characters/)).toBeVisible();
  expect(posts).toBe(0);
});

test("mid-list failure retries only remaining tasks, lost answer does not duplicate, and shared fields apply to every task", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "RetryList");
  const reader = await newReader(api, team);
  const label = await api.request(createLabelRoute, {
    body: { projectId: team.id, name: "Batch", color: "#5e6ad2" },
  });
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}`);

  const newTaskButton = page.locator("main header").getByRole("button", {
    name: "New task",
    exact: true,
  });
  await newTaskButton.click();
  const dialog = composer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });

  await pasteInto(title, "1. Alpha\n2. Beta\n3. Gamma");
  await dialog
    .getByRole("button", { name: "Create 3 tasks", exact: true })
    .click();
  await chooseFromChip(propertyChip(dialog, "Priority"), "High");
  await dialog.getByRole("button", { name: /^Labels\b/ }).click();
  await page.getByRole("menuitemcheckbox", { name: label.name }).click();
  await page.keyboard.press("Escape");
  const description = dialog.getByRole("textbox", { name: "Description" });
  await description.click();
  await page.keyboard.type("Shared notes.");

  const seen: { title: string; key: string | undefined }[] = [];
  let failSecondOnce = true;
  let loseThirdOnce = true;
  await page.route("**/api/v1/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as { title: string };
    seen.push({
      title: body.title,
      key: route.request().headers()["idempotency-key"],
    });
    if (body.title === "Beta" && failSecondOnce) {
      failSecondOnce = false;
      await route.fulfill({
        status: 500,
        contentType: "application/problem+json",
        body: JSON.stringify({
          type: "about:blank",
          title: "Server busy",
          status: 500,
        }),
      });
      return;
    }
    if (body.title === "Gamma" && loseThirdOnce) {
      loseThirdOnce = false;
      const response = await fetchFromItsOwnAddress(route, context);
      expect(response.status()).toBe(201);
      await route.fulfill({ status: 500, body: "Answer lost" });
      return;
    }
    return route.fallback();
  });

  await dialog
    .getByRole("button", { name: "Create 3 tasks", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText("Server busy");
  await expect(
    dialog.getByRole("textbox", { name: "Task 1 title" }),
  ).toHaveValue("Beta");
  await expect(
    dialog.getByRole("textbox", { name: "Task 2 title" }),
  ).toHaveValue("Gamma");
  await expect(
    dialog.getByRole("button", { name: "Create 2 tasks", exact: true }),
  ).toBeVisible();

  await dialog
    .getByRole("button", { name: "Create 2 tasks", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(
    dialog.getByRole("textbox", { name: "Task 1 title" }),
  ).toHaveValue("Gamma");
  await expect(
    dialog.getByRole("button", { name: "Create 1 task", exact: true }),
  ).toBeVisible();

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await newTaskButton.click();
  await expect(
    dialog.getByRole("textbox", { name: "Task 1 title" }),
  ).toHaveValue("Gamma");
  await dialog
    .getByRole("button", { name: "Create 1 task", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expectFocusOn(newTaskButton);

  const gammaKeys = seen.filter((s) => s.title === "Gamma").map((s) => s.key);
  expect(gammaKeys).toEqual([expect.any(String), gammaKeys[0]]);

  const created = await reader.api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  expect(created.map((t) => t.title).sort()).toEqual([
    "Alpha",
    "Beta",
    "Gamma",
  ]);
  for (const task of created) {
    expect(task.priority).toBe(2);
    expect(task.description).toContain("Shared notes.");
    expect(task.labelIds).toEqual([label.id]);
  }
});

test("keyboard creation names first and last identifiers, survives reload and closing mid-creation, and fits 390 px", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "KeyTeam");
  const reader = await newReader(api, team);
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}`);

  const newTaskButton = page.locator("main header").getByRole("button", {
    name: "New task",
    exact: true,
  });
  await newTaskButton.focus();
  await page.keyboard.press("Enter");
  const dialog = composer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });

  await pasteInto(title, "- One\n- Two\n- Three");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expectFocusOn(dialog.getByRole("textbox", { name: "Task 1 title" }));

  let holdSecond: (() => void) | undefined;
  const secondHeld = new Promise<void>((resolve) => {
    holdSecond = resolve;
  });
  let secondArrived: (() => void) | undefined;
  const waitSecond = new Promise<void>((resolve) => {
    secondArrived = resolve;
  });
  await page.route("**/api/v1/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as { title: string };
    if (body.title === "Two") {
      secondArrived?.();
      await secondHeld;
    }
    return route.fallback();
  });

  await page.keyboard.press("Control+Enter");
  await waitSecond;
  await expect(dialog.getByRole("status")).toContainText(
    "Creating task 2 of 3",
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  holdSecond?.();

  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = sessionStorage.getItem("resolay-compose-draft");
        return raw
          ? JSON.parse(raw).drafts?.titles?.map(
              (t: { title: string }) => t.title,
            )
          : null;
      }),
    )
    .toEqual(["Three"]);

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await newTaskButton.click();
  await expect(
    dialog.getByRole("textbox", { name: "Task 1 title" }),
  ).toHaveValue("Three");
  await dialog.getByRole("button", { name: "Discard" }).click();

  await resizeApp(page, { width: 390, height: 844 });
  await newTaskButton.click();
  await pasteInto(
    dialog.getByRole("textbox", { name: "Title" }),
    "First at 390\nSecond at 390\nThird at 390",
  );
  await dialog
    .getByRole("button", { name: "Create 3 tasks", exact: true })
    .click();
  await expectNoHorizontalScroll(page);
  await dialog
    .getByRole("button", { name: "Create 3 tasks", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("status").filter({
      hasText: new RegExp(
        `Created 3 tasks \\(${team.key}-\\d+ to ${team.key}-\\d+\\)`,
      ),
    }),
  ).toBeVisible();
  await expectFocusOn(newTaskButton);
});
