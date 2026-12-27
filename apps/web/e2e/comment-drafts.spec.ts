import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  type Project,
  setProjectMemberRoute,
  type Task,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

function suffix() {
  return randomBytes(3).toString("hex");
}

async function newProject(api: Client, name: string): Promise<Project> {
  const key = `C${suffix().toUpperCase()}`;
  return api.request(createProjectRoute, {
    body: { key, name: `${name} ${key}` },
  });
}

async function newTask(
  api: Client,
  project: Project,
  title: string,
): Promise<Task> {
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title },
  });
  return task;
}

const commentBox = (page: Page) =>
  page.getByRole("textbox", { name: "Comment", exact: true });

const sendButton = (page: Page) =>
  page.getByRole("button", { name: "Comment", exact: true });

const activity = (page: Page) => page.getByRole("region", { name: "Activity" });

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "390 px", width: 390, height: 844 },
]) {
  test(`keeps per-task comment drafts across navigation, reload, failed sends, and same-person sign-in, and clears them on send or sign-out (${viewport.name})`, async ({
    page,
  }) => {
    const { api } = await workspace();
    const project = await newProject(api, "Drafts");
    const reader = await newReader(api, project);
    const teammate = await newReader(api, project);
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: teammate.user.id },
      body: { role: "member" },
    });
    const first = await newTask(api, project, `First task ${suffix()}`);
    const second = await newTask(api, project, `Second task ${suffix()}`);

    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    await signIn(page, reader.credentials);

    await page.goto(`/tasks/${first.identifier}`);
    await commentBox(page).click();
    await page.keyboard.type(`Ask @${teammate.user.handle}`);
    await page.keyboard.press("Enter");
    await page.keyboard.type(" about the first draft.");
    await expect(
      commentBox(page).locator(`[data-mention="${teammate.user.handle}"]`),
    ).toBeVisible();

    await page.goto(`/tasks/${second.identifier}`);
    await commentBox(page).click();
    await page.keyboard.type("Second draft stays until sent.");

    await page.goto("/my-tasks/assigned");
    await expect(page).toHaveURL("/my-tasks/assigned");

    await page.goto(`/tasks/${first.identifier}`);
    await page.reload();
    await expect(commentBox(page)).toContainText("about the first draft.");
    await expect(
      commentBox(page).locator(`[data-mention="${teammate.user.handle}"]`),
    ).toBeVisible();
    await expect(commentBox(page)).not.toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expectNoHorizontalScroll(page);

    await page.route(
      `**/api/v1/tasks/${first.identifier}/comments`,
      async (route) => {
        if (route.request().method() === "POST") {
          await route.fulfill({ status: 500, body: "server error" });
          return;
        }
        await route.fallback();
      },
    );
    await sendButton(page).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await page.unrouteAll({ behavior: "ignoreErrors" });

    await page.reload();
    await expect(commentBox(page)).toContainText("about the first draft.");

    await sendButton(page).click();
    await expect(activity(page)).toContainText("about the first draft.");
    await expect(commentBox(page)).toHaveText("");
    await page.reload();
    await expect(commentBox(page)).toHaveText("");

    await page.goto(`/tasks/${second.identifier}`);
    await expect(commentBox(page)).toHaveText("Second draft stays until sent.");

    await page.context().clearCookies();
    await page.reload();
    await expect(page).toHaveURL(/\/sign-in/);
    await page.getByLabel("Email").fill(reader.credentials.email);
    await page.getByLabel("Password").fill(reader.credentials.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`/tasks/${second.identifier}`);
    await expect(commentBox(page)).toHaveText("Second draft stays until sent.");

    if (viewport.width < 768) {
      await page.getByRole("button", { name: "Open navigation" }).click();
    }
    const menu = await openWorkspaceMenu(page);
    await menu.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL("/sign-in");

    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${second.identifier}`);
    await expect(commentBox(page)).toHaveText("");
  });
}

test("sending on a slow connection clears the draft before the answer so returning shows an empty box and posts one comment", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Slow");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Slow comment ${suffix()}`);

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = () => {};
  const requestStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route(
    `**/api/v1/tasks/${task.identifier}/comments`,
    async (route) => {
      if (route.request().method() === "POST") {
        started();
        await held;
      }
      await route.fallback();
    },
  );

  await commentBox(page).click();
  await page.keyboard.type("Posted once on a slow link.");
  await sendButton(page).click();
  await requestStarted;

  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "My tasks" })
    .click();
  await expect(page).toHaveURL("/my-tasks/assigned");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
  await expect(commentBox(page)).toHaveText("");

  release();
  await expect(activity(page)).toContainText("Posted once on a slow link.");
  await expect(
    activity(page)
      .getByRole("article")
      .filter({ hasText: "Posted once on a slow link." }),
  ).toHaveCount(1);
});

test("a hand-off note closed with Escape or a click outside is there again for the same task, after a reload too, and goes away when it is sent or the person signs out", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Relay");
  const reader = await newReader(api, project);
  const teammate = await newReader(api, project);
  const task = await newTask(api, project, `Relay ${suffix()}`);
  const other = await newTask(api, project, `Other ${suffix()}`);
  const dialog = page.getByRole("dialog");
  const note = dialog.getByRole("textbox", { name: "Hand-off note" });
  const open = async (identifier: string, name = "Delegate to…") => {
    await page.goto(`/tasks/${identifier}`);
    await page.getByRole("button", { name }).click();
    await expect(note).toBeVisible();
  };
  await signIn(page, reader.credentials);
  await open(task.identifier);
  await note.focus();
  await dialog.getByRole("button", { name: "Cancel" }).evaluate((cancel) => {
    const editor = cancel.closest("form")?.querySelector('[role="textbox"]');
    const data = new DataTransfer();
    data.setData("text/plain", "The key is under the pot");
    editor?.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, clipboardData: data }),
    );
    (cancel as HTMLButtonElement).click();
  });
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Delegate to…" }).click();
  await expect(note).toHaveText("The key is under the pot");
  await expect(dialog.locator(":focus")).toHaveCount(1);
  await page.evaluate(() => new Promise((done) => setTimeout(done)));
  await page.mouse.click(5, 5);
  await expect(dialog).toHaveCount(0);

  await open(other.identifier);
  await expect(note).toHaveText("");
  await open(task.identifier);
  await expect(note).toHaveText("The key is under the pot");

  const held = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<string>();
  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    if (route.request().method() === "PATCH") {
      arrived.resolve(route.request().postDataJSON().handoffNote);
      await held.promise;
    }
    await route.fallback();
  });
  const read = Promise.withResolvers<void>();
  await page.context().route(/\/api\/v1\/tasks\/[^/]+\?/, async (route) => {
    await read.promise;
    await route.fallback();
  });
  await dialog.getByLabel("Delegate").selectOption(teammate.user.id);
  await note.press("End");
  await note.evaluate((editor) => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage && key === "resolay-comment-drafts")
        throw new DOMException("Storage is full", "QuotaExceededError");
      write.call(this, key, value);
    };
    document.addEventListener(
      "restore-draft-writes",
      () => {
        Storage.prototype.setItem = write;
      },
      { once: true },
    );
    const data = new DataTransfer();
    data.setData("text/plain", ".");
    editor.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, clipboardData: data }),
    );
  });
  await expect(dialog.getByRole("alert")).toContainText(
    "This text is not saved",
  );
  await page.evaluate(() =>
    document.dispatchEvent(new Event("restore-draft-writes")),
  );
  await note.press("Backspace");
  await page.keyboard.type(".");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  expect(await arrived.promise).toBe("The key is under the pot.");
  await expect(note).toHaveAttribute("contenteditable", "false");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  held.resolve();
  await expect(
    page.getByRole("button", { name: "End delegation" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Delegate to…" }).click();
  await expect(note).toHaveText("");
  await page.keyboard.press("Escape");
  read.resolve();

  await open(task.identifier, "End delegation");
  await note.click();
  await page.keyboard.type("Done early.");
  await page.keyboard.press("Escape");
  await open(task.identifier, "End delegation");
  await expect(note).toHaveText("Done early.");
  await page.keyboard.press("Escape");
  await (await openWorkspaceMenu(page))
    .getByRole("menuitem", { name: "Sign out" })
    .click();
  await expect(page).toHaveURL("/sign-in");
  await signIn(page, reader.credentials);
  await open(task.identifier, "End delegation");
  await expect(note).toHaveText("");
});
