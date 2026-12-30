import { join } from "node:path";
import {
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  listTasksRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Page, type Route, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

test.use({ serviceWorkers: "block", colorScheme: "light" });

async function team() {
  const { api } = await workspace();
  const project = await api.request(createProjectRoute, {
    body: {
      key: `T${uniqueSuffix().toUpperCase()}`,
      name: "Print studio",
    },
  });
  const makeTask = async (title: string) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title },
      })
    ).task;
  return { api, project, makeTask };
}

async function capture(page: Page, name: string) {
  const folder = process.env.RESOLAY_TYPED_TEXT_CAPTURES;
  if (!folder) return;
  for (const [width, height] of [
    [1280, 900],
    [390, 844],
  ] as const) {
    if (name === "sub-task-warning" && width !== 390) continue;
    await page.setViewportSize({ width, height });
    await page
      .getByText(
        name === "template"
          ? "New template"
          : "This text is not saved in this browser.",
        { exact: name === "template" },
      )
      .scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(folder, `${name}-${width}.png`) });
  }
}

test("dismissing an edited template asks before discarding and an untouched template closes immediately", async ({
  page,
}) => {
  const { api, project } = await team();
  await openSignedIn(page, api, `/teams/${project.key}/settings/templates`);
  const add = page
    .getByRole("region", { name: "Templates" })
    .getByRole("button", { name: "New" });
  const template = page.getByRole("dialog", { name: "New template" });
  await add.click();
  await page.keyboard.press("Escape");
  await expect(template).toHaveCount(0);
  await expect(add).toBeFocused();
  await add.click();
  await expect(template).toBeVisible();
  await page.evaluate(() => new Promise((done) => setTimeout(done)));
  await page.mouse.click(5, 5);
  await expect(template).toHaveCount(0);
  await add.click();
  await template.getByLabel("Name").fill("Proof review");
  await template.getByLabel("Title").fill("Check the cover");
  const description = template.getByLabel("Description");
  await description.fill("Check the trim and the spine.");
  await capture(page, "template");
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toBe("Discard template changes?");
    await dialog.dismiss();
  });
  await page.mouse.click(5, 5);
  await expect(description).toHaveValue("Check the trim and the spine.");
  const question = page.waitForEvent("dialog");
  const dismissWithEscape = page.keyboard.press("Escape");
  const dialog = await question;
  expect(dialog.message()).toBe("Discard template changes?");
  await dialog.accept();
  await dismissWithEscape;
  await expect(template).toHaveCount(0);
  await expect(add).toBeFocused();
  await add.click();
  await expect(description).toHaveValue("");
});

async function proofTask(page: Page) {
  const { api, project, makeTask } = await team();
  const reader = await newReader(api, project);
  const task = await makeTask("Prepare proof");
  const open = () =>
    openSignedIn(page, reader.api, `/tasks/${task.identifier}`);

  const relations = page.getByRole("region", { name: "Relations" });
  const add = relations.getByRole("button", { name: "Add sub-task" });
  const title = relations.getByRole("textbox", { name: "Sub-task title" });
  const date = relations.getByLabel("Sub-task due date");
  return {
    api,
    project,
    reader,
    task,
    makeTask,
    open,
    relations,
    add,
    title,
    date,
  };
}

test("a sub-task draft keeps its title, label and native date on its own task", async ({
  page,
  context,
}) => {
  const { api, project, task, makeTask, open, relations, add, title, date } =
    await proofTask(page);
  const label = await api.request(createLabelRoute, {
    body: { name: "Print review", color: "#445588", projectId: project.id },
  });
  const other = await makeTask("Ship copies");
  await open();
  await add.click();
  await title.fill("Check the cover proof");
  await relations.getByRole("button", { name: "Labels", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: label.name }).click();
  await page.keyboard.press("Escape");
  await expect(date).toHaveAttribute("type", "date");
  await date.focus();
  await page.keyboard.type("12");
  await expect(date).toHaveValue("");
  await page.reload();
  await expect(title).toHaveValue("Check the cover proof");
  await expect(date).toHaveValue("");
  await date.fill("2026-12-30");
  await setWorkerOffline(context, true);
  await expect(add).toHaveCount(0);
  await setWorkerOffline(context, false);
  await expect(add).toBeVisible();
  await page.evaluate((taskId) => {
    const key = "resolay-comment-drafts";
    const stored = JSON.parse(sessionStorage.getItem(key) ?? "null");
    const slot = `sub-task/${taskId}`;
    const draft = JSON.parse(stored.drafts[slot]);
    draft.labelIds.push(crypto.randomUUID());
    stored.drafts[slot] = JSON.stringify(draft);
    sessionStorage.setItem(key, JSON.stringify(stored));
  }, task.id);
  await page.reload();
  await expect(title).toHaveValue("Check the cover proof");
  await expect(date).toHaveValue("2026-12-30");
  await expect(
    relations.getByRole("button", { name: label.name }),
  ).toBeVisible();
  await page.goto(`/tasks/${other.identifier}`);
  await add.click();
  await expect(title).toHaveValue("");
  await page.goto(`/tasks/${task.identifier}`);
  await expect(date).toHaveValue("2026-12-30");
});

test("a sub-task draft survives a failed submit and preserves edits during a successful one", async ({
  page,
}) => {
  const { api, project, task, open, relations, add, title, date } =
    await proofTask(page);
  const label = await api.request(createLabelRoute, {
    body: { name: "Print review", color: "#445588", projectId: project.id },
  });
  await open();
  await add.click();
  await title.fill("Check the cover proof");
  await date.fill("2026-12-30");
  await relations.getByRole("button", { name: "Labels", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: label.name }).click();
  await page.keyboard.press("Escape");
  const refuse = async (route: Route) => {
    if (route.request().method() === "POST")
      await route.fulfill({ status: 500 });
    else await route.fallback();
  };
  await page.route("**/api/v1/tasks", refuse);
  await title.press("Enter");
  await expect(
    relations.getByRole("button", { name: "Add again" }),
  ).toBeVisible();
  await page.unroute("**/api/v1/tasks", refuse);
  await page.reload();
  await expect(title).toHaveValue("Check the cover proof");
  await expect(date).toHaveValue("2026-12-30");
  await expect(
    relations.getByRole("button", { name: label.name }),
  ).toBeVisible();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/v1/tasks", async (route) => {
    if (route.request().method() === "POST") await release.promise;
    await route.fallback();
  });
  await title.press("Enter");
  await title.fill("Next proof");
  release.resolve();
  await expect(
    relations.getByRole("link", { name: /Check the cover proof/ }),
  ).toBeVisible();
  const children = await api.request(listTasksRoute, {
    query: { parent: task.identifier },
  });
  expect(children.data).toMatchObject([
    {
      title: "Check the cover proof",
      dueOn: "2026-12-30",
      labelIds: [label.id],
    },
  ]);
  await page.reload();
  await expect(title).toHaveValue("Next proof");
  await title.fill("");
  await page.reload();
  await expect(add).toBeVisible();
  await expect(title).toHaveCount(0);
});

test("a sub-task draft can be discarded after storage recovers or a stored draft is invalid", async ({
  page,
}) => {
  const { task, open, relations, add, title } = await proofTask(page);
  await open();
  await add.click();
  await title.fill("Discard this proof");
  await page.evaluate(() => {
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (key) {
      if (!document.body.hasAttribute("data-allow-writes"))
        throw new DOMException("Storage is blocked");
      remove.call(this, key);
    };
  });
  await title.press("Escape");
  await expect(relations.getByRole("alert")).toContainText(
    "This text is not saved",
  );
  await page.evaluate(() =>
    document.body.setAttribute("data-allow-writes", ""),
  );
  await add.click();
  await title.fill("Replacement");
  await expect(relations.getByRole("alert")).toHaveCount(0);
  await title.press("Escape");
  await page.reload();
  await expect(add).toBeVisible();
  await expect(title).toHaveCount(0);
  for (const broken of ["{", '{"title":"Older draft"}']) {
    await add.click();
    await title.fill("Replace this draft");
    await page.evaluate(
      ({ taskId, broken }) => {
        const key = "resolay-comment-drafts";
        const stored = JSON.parse(sessionStorage.getItem(key) ?? "null");
        stored.drafts[`sub-task/${taskId}`] = broken;
        sessionStorage.setItem(key, JSON.stringify(stored));
      },
      { taskId: task.id, broken },
    );
    await page.reload();
    await expect(add).toBeVisible();
    await expect(title).toHaveCount(0);
  }
});

test("a sub-task draft clears on sign-out and is scoped to its account", async ({
  page,
  context,
}) => {
  const { api, project, reader, task, open, add, title } =
    await proofTask(page);
  const teammate = await newReader(api, project);
  await open();
  await add.click();
  await title.fill("Clear at sign-out");
  await (await openWorkspaceMenu(page))
    .getByRole("menuitem", { name: "Sign out" })
    .click();
  await expect(page).toHaveURL("/sign-in");
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(add).toBeVisible();
  await expect(title).toHaveCount(0);
  await add.click();
  await title.fill("Keep within this account");
  await context.clearCookies();
  await page.reload();
  await expect(page).toHaveURL(/\/sign-in/);
  await signIn(page, teammate.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(add).toBeVisible();
  await expect(title).toHaveCount(0);
  await add.click();
  await expect(title).toHaveValue("");
});

async function refuseDraftWrites(page: Page) {
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (
        this === sessionStorage &&
        !document.body.hasAttribute("data-allow-writes")
      )
        throw new DOMException("Storage is full", "QuotaExceededError");
      write.call(this, key, value);
    };
  });
}

test("a draft storage failure announces one warning and typing continues until storage recovers", async ({
  page,
}) => {
  const { api, makeTask } = await team();
  const task = await makeTask("Review the proof");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const comment = page.getByRole("textbox", { name: "Comment", exact: true });
  await expect(comment).toBeVisible();
  await refuseDraftWrites(page);
  const warningText =
    "This text is not saved in this browser. It goes away when you close the page.";
  const warning = page.getByRole("alert").filter({ hasText: warningText });
  await page.evaluate((text) => {
    let announcements = 0;
    const containsAlert = (node: Node) =>
      node instanceof Element &&
      [node, ...node.querySelectorAll('[role="alert"]')].some(
        (element) =>
          element.getAttribute("role") === "alert" &&
          element.textContent === text,
      );
    new MutationObserver((records) => {
      for (const record of records) {
        const changed =
          record.target instanceof Element
            ? record.target
            : record.target.parentElement;
        announcements += [...record.addedNodes].filter(containsAlert).length;
        if (changed?.closest('[role="alert"]')?.textContent === text)
          announcements += 1;
      }
      document.body.dataset.draftAnnouncements = String(announcements);
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  }, warningText);
  await comment.fill("The proof is ready");
  await expect(warning).toHaveCount(1);
  await comment.press("End");
  await page.keyboard.type(" for review.");
  await expect(comment).toHaveText("The proof is ready for review.");
  await expect(warning).toHaveCount(1);
  await expect(page.locator("body")).toHaveAttribute(
    "data-draft-announcements",
    "1",
  );
  await capture(page, "storage-warning");
  await page.evaluate(() =>
    document.body.setAttribute("data-allow-writes", ""),
  );
  await comment.press("End");
  await page.keyboard.type(" Check the trim.");
  await expect(warning).toHaveCount(0);
  await page.reload();
  await expect(comment).toHaveText(
    "The proof is ready for review. Check the trim.",
  );
  const relations = page.getByRole("region", { name: "Relations" });
  await relations.getByRole("button", { name: "Add sub-task" }).click();
  await refuseDraftWrites(page);
  await relations
    .getByRole("textbox", { name: "Sub-task title" })
    .fill("Check the trim");
  await relations.getByLabel("Sub-task due date").fill("2026-12-30");
  await expect(relations.getByRole("alert")).toHaveText(warningText);
  await capture(page, "sub-task-warning");
});
