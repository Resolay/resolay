import {
  archiveTaskRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listTasksRoute,
  type Project,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const narrow = { width: 390, height: 844 };

async function openedTask(
  page: Page,
  title: string,
  comment?: string,
  description?: string,
) {
  const { api } = await workspace();
  const key = `E${uniqueSuffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Editing ${key}` },
  });
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title, description },
  });
  const params = { ref: task.identifier };
  await api.request(createCommentRoute, {
    params,
    body: { body: "A comment of someone else." },
  });
  if (comment !== undefined)
    await reader.api.request(createCommentRoute, {
      params,
      body: { body: comment },
    });
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  await expect(titleField(page)).toHaveValue(title);
  return { api, reader, task, params, project };
}

const titleField = (page: Page) =>
  page.getByRole("textbox", { name: "Task title" });

const articles = (page: Page) =>
  page.getByRole("region", { name: "Activity" }).getByRole("article");

const commentActions = (page: Page) =>
  articles(page).last().getByRole("button", { name: "Comment actions" });

const commentEditor = (page: Page) =>
  page.getByRole("textbox", { name: "Edit comment" });

const newComment = (page: Page) =>
  page.getByRole("textbox", { name: "Comment", exact: true });

const storedTask = ({ api }: Reader, { id }: Task) =>
  api.request(getTaskRoute, { params: { ref: id }, query: {} });

async function holdFirst(page: Page, method: string, path: string) {
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let first = true;
  await page.route(path, async (route) => {
    if (route.request().method() === method && first) {
      first = false;
      arrived.resolve();
      await held.promise;
    }
    await route.fallback();
  });
  return { arrived: arrived.promise, release: held.resolve };
}

const refuseTitles = (page: Page, task: Task) =>
  page.route(`**/api/v1/tasks/${task.identifier}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({
          status: 403,
          contentType: "application/problem+json",
          json: {
            type: "urn:resolay:problem:forbidden",
            title: "Not allowed here",
            status: 403,
          },
        })
      : route.fallback(),
  );

async function chooseFrom(page: Page, menu: string, item: string) {
  await (menu === "Comment actions"
    ? commentActions(page)
    : page.getByRole("button", { name: menu })
  ).click();
  await page
    .getByRole("menu", { name: menu })
    .getByRole("menuitem", { name: item })
    .click();
}

async function leaveAndReturn(page: Page, task: Task, project: Project) {
  await page
    .getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("link", { name: project.name })
    .click();
  await expect(page).toHaveURL(`/teams/${project.key}`);
  await page.getByRole("link", { name: task.identifier }).click();
}

async function editComment(page: Page) {
  await chooseFrom(page, "Comment actions", "Edit…");
  await expect(commentEditor(page)).toBeFocused();
}

test("the title is edited in place: Enter and leaving the field save it, Escape restores it, and an empty title is not saved", async ({
  page,
}) => {
  const { reader, task } = await openedTask(page, "Mend the fence");
  const title = titleField(page);

  await title.click();
  await title.fill("Mend the north fence");
  await title.press("Enter");
  await expect(title).not.toBeFocused();
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Mend the north fence");

  await title.fill("Mend the south fence");
  await page.getByRole("heading", { name: "Activity" }).click();
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Mend the south fence");
  await expect(
    page
      .getByRole("region", { name: "Activity" })
      .getByRole("listitem")
      .filter({ hasText: "renamed the task" }),
  ).toHaveCount(2);

  const { version } = await storedTask(reader, task);
  await title.fill("Never saved");
  await title.press("Escape");
  await expect(title).toHaveValue("Mend the south fence");
  await title.press("Enter");
  await title.fill("   ");
  await title.press("Enter");
  await expect(title).toHaveValue("Mend the south fence");
  await page.reload();
  await expect(title).toHaveValue("Mend the south fence");
  expect((await storedTask(reader, task)).version).toBe(version);
});

test("a title typed just before Back is saved", async ({ page }) => {
  const { reader, task, project } = await openedTask(page, "Oil the hinges");
  await page.goto(`/teams/${project.key}`);
  await page.getByRole("link", { name: task.identifier }).click();
  await titleField(page).fill("Oil the gate hinges");
  await page.goBack();
  await expect(page).toHaveURL(`/teams/${project.key}`);
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Oil the gate hinges");
});

const notSaved = "Not saved yet. It is saved when you are back online.";

test("typing during two title saves waits for each new Enter", async ({
  page,
}) => {
  const { reader, task } = await openedTask(page, "Check the order");
  const path = `**/api/v1/tasks/${task.identifier}`;
  const first = await holdFirst(page, "PATCH", path);
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") sent.push(request.postDataJSON().title);
  });
  const title = titleField(page);
  await title.fill("Check delivery");
  await title.press("Enter");
  await first.arrived;
  await title.press("End");
  await page.keyboard.type(" be");
  const second = await holdFirst(page, "PATCH", path);
  try {
    first.release();
    await expect(
      page.getByText(/renamed the task to “Check delivery”/),
    ).toHaveCount(1);
    await page.keyboard.type("fore");
    await expect(title).toBeFocused();
    await expect(title).toHaveValue("Check delivery before");
    expect(sent).toEqual(["Check delivery"]);
    await title.press("Enter");
    await second.arrived;
    await title.press("End");
    await page.keyboard.type(" Friday");
  } finally {
    second.release();
  }
  await expect(
    page.getByText(/renamed the task to “Check delivery before”/),
  ).toHaveCount(1);
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("Check delivery before Friday");
  expect((await storedTask(reader, task)).title).toBe("Check delivery before");
  await title.press("Enter");
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Check delivery before Friday");
  await expect(title).toHaveValue("Check delivery before Friday");
  expect(sent).toEqual([
    "Check delivery",
    "Check delivery before",
    "Check delivery before Friday",
  ]);
});

test("Enter during a title save queues that text and leaves later typing in the field", async ({
  page,
}) => {
  const { reader, task } = await openedTask(page, "Check the order");
  const first = await holdFirst(
    page,
    "PATCH",
    `**/api/v1/tasks/${task.identifier}`,
  );
  const title = titleField(page);
  await title.fill("Check delivery");
  await title.press("Enter");
  await first.arrived;
  try {
    await title.fill("Check delivery before");
    await title.press("Enter");
    await title.fill("Check delivery before Friday");
  } finally {
    first.release();
  }
  await expect(
    page.getByText(/renamed the task to “Check delivery before”/),
  ).toBeVisible();
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("Check delivery before Friday");
  expect((await storedTask(reader, task)).title).toBe("Check delivery before");
  await title.press("Enter");
  await expect(
    page.getByText(/renamed the task to “Check delivery before Friday”/),
  ).toBeVisible();
});

test("three spaces submitted during a title save restore the saved title", async ({
  page,
}) => {
  const { reader, task } = await openedTask(page, "Check the order");
  const first = await holdFirst(
    page,
    "PATCH",
    `**/api/v1/tasks/${task.identifier}`,
  );
  const title = titleField(page);
  await title.fill("Check delivery");
  await title.press("Enter");
  await first.arrived;
  try {
    await title.fill("   ");
    await title.press("Enter");
  } finally {
    first.release();
  }
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Check delivery");
  await expect(title).toHaveValue("Check delivery");
});

test("Escape discards typing during a title save", async ({ page }) => {
  const { reader, task } = await openedTask(page, "Check the order");
  const save = await holdFirst(
    page,
    "PATCH",
    `**/api/v1/tasks/${task.identifier}`,
  );
  const title = titleField(page);
  await title.fill("Check delivery");
  await title.press("Enter");
  await save.arrived;
  try {
    await title.press("End");
    await page.keyboard.type(" next week");
    await title.press("Escape");
    await expect(title).toBeFocused();
    await expect(title).toHaveValue("Check delivery");
  } finally {
    save.release();
  }
  await expect(
    page.getByText(/renamed the task to “Check delivery”/),
  ).toHaveCount(1);
  expect((await storedTask(reader, task)).title).toBe("Check delivery");
  await expect(title).toHaveValue("Check delivery");
});

test("typing a title back to its saved value leaves no reload warning", async ({
  page,
}) => {
  await openedTask(page, "Check delivery");
  const title = titleField(page);
  await title.click();
  await title.press("End");
  await page.keyboard.type("x");
  await title.press("Backspace");
  const leaving = Promise.race([
    page.waitForEvent("dialog"),
    page.waitForEvent("framenavigated").then(() => null),
  ]);
  void page.evaluate(() => location.reload()).catch(() => {});
  const warning = await leaving;
  await warning?.dismiss();
  expect(warning).toBeNull();
  await expect(title).toHaveValue("Check delivery");
});

test("reloading with only an offline title warns before leaving", async ({
  page,
  context,
}) => {
  const { reader, task } = await openedTask(page, "Sort the labels");
  await titleField(page).click();
  await setWorkerOffline(context, true);
  await titleField(page).fill("Sort the return labels");
  await titleField(page).press("Enter");
  await expect(page.getByRole("alert")).toHaveText(notSaved);
  const leaving = Promise.race([
    page.waitForEvent("dialog"),
    page.waitForEvent("framenavigated").then(() => null),
  ]);
  void page.evaluate(() => location.reload()).catch(() => {});
  const warning = await leaving;
  expect(warning?.type()).toBe("beforeunload");
  await warning?.dismiss();
  await expect(titleField(page)).toHaveValue("Sort the return labels");
  await setWorkerOffline(context, false);
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Sort the return labels");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

const descriptionField = (page: Page) =>
  page.getByRole("textbox", { name: "Description" });

test("a title and a description written offline say that they are not saved yet, and are saved when the connection returns", async ({
  page,
  context,
}) => {
  const { reader, task } = await openedTask(page, "Turn the soil");
  await expect(descriptionField(page)).toBeVisible();
  await setWorkerOffline(context, true);
  await titleField(page).fill("Turn the wet soil");
  await titleField(page).press("Enter");
  await descriptionField(page).click();
  await page.keyboard.type("Start at the gate.", { delay: 70 });
  await expect(page.getByRole("alert")).toHaveText([notSaved, notSaved]);
  await expect(descriptionField(page)).toBeFocused();
  expect(await storedTask(reader, task)).toMatchObject({
    title: "Turn the soil",
    description: "",
  });

  await setWorkerOffline(context, false);
  await expect
    .poll(async () => {
      const { title, description } = await storedTask(reader, task);
      return [title, description.trim()];
    })
    .toEqual(["Turn the wet soil", "Start at the gate."]);
  await expect(page.getByRole("alert")).toHaveText([]);
  await expect(descriptionField(page)).toHaveText("Start at the gate.");
});

test("a title and a description written offline are saved from another page when the connection returns", async ({
  page,
  context,
}) => {
  const { reader, task } = await openedTask(page, "Net the pond");
  await expect(descriptionField(page)).toBeVisible();
  await setWorkerOffline(context, true);
  await titleField(page).fill("Net the small pond");
  await titleField(page).press("Enter");
  await descriptionField(page).click();
  await page.keyboard.type("Before the leaves fall.");
  await expect(page.getByRole("alert")).toHaveText([notSaved, notSaved]);
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "My tasks" })
    .click();
  await expect(titleField(page)).toHaveCount(0);
  await setWorkerOffline(context, false);
  await expect
    .poll(async () => {
      const { title, description } = await storedTask(reader, task);
      return [title, description.trim()];
    })
    .toEqual(["Net the small pond", "Before the leaves fall."]);
});

test("a title and a description written offline wait for a choice when someone else changed them meanwhile", async ({
  page,
  context,
}) => {
  const { api, reader, task, params } = await openedTask(page, "Dig a ditch");
  await expect(descriptionField(page)).toBeVisible();
  await setWorkerOffline(context, true);
  await titleField(page).fill("Dig a deep ditch");
  await titleField(page).press("Enter");
  await descriptionField(page).click();
  await page.keyboard.type("Along the hedge.");
  await expect(page.getByRole("alert")).toHaveText([notSaved, notSaved]);
  const theirs = { title: "Dig a drain", description: "Along the road." };
  await api.request(updateTaskRoute, { params, body: theirs });

  await setWorkerOffline(context, false);
  await expect(
    page.getByRole("button", { name: "Keep my title" }),
  ).toBeVisible();
  const mine = page.getByRole("button", { name: "Keep my version" });
  await expect(mine).toBeVisible();
  await expect(page.getByText(notSaved)).toHaveCount(0);
  await expect(titleField(page)).toHaveValue("Dig a deep ditch");
  await expect(descriptionField(page)).toHaveText("Along the hedge.");
  expect(await storedTask(reader, task)).toMatchObject(theirs);
  await mine.click();
  await page.getByRole("button", { name: "Keep my title" }).click();
  await expect
    .poll(async () => {
      const { title, description } = await storedTask(reader, task);
      return [title, description.trim()];
    })
    .toEqual(["Dig a deep ditch", "Along the hedge."]);
});

for (const laterText of [undefined, "Order seeds today and tomorrow"]) {
  test(`reconnecting saves the latest confirmed title ${laterText ? "while keeping unconfirmed typing" : "after a failed first request"}`, async ({
    page,
    context,
  }) => {
    const { reader, task } = await openedTask(page, "Order");
    const title = titleField(page);
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sent: string[] = [];
    await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      sent.push(route.request().postDataJSON().title);
      if (sent.length !== 1) return route.fallback();
      arrived.resolve();
      await release.promise;
      await route.abort();
    });
    await title.fill("Order seeds");
    await title.press("Enter");
    await arrived.promise;
    try {
      await setWorkerOffline(context, true);
      await title.fill("Order seeds today");
      await title.press("Enter");
      if (laterText) await title.fill(laterText);
    } finally {
      release.resolve();
    }
    await expect(page.getByRole("alert")).toHaveText(notSaved);
    await setWorkerOffline(context, false);
    await expect.poll(() => sent).toEqual(["Order seeds", "Order seeds today"]);
    await expect
      .poll(async () => (await storedTask(reader, task)).title)
      .toBe("Order seeds today");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(title).toHaveValue(laterText ?? "Order seeds today");
    if (laterText) {
      await expect(title).toBeFocused();
      await title.press("Escape");
      await expect(title).toHaveValue("Order seeds today");
    }
  });
}

test("typing after an offline confirmation keeps the pending save and the later draft", async ({
  page,
  context,
}) => {
  const { reader, task } = await openedTask(page, "Order");
  const title = titleField(page);
  await setWorkerOffline(context, true);
  await title.fill("Order seeds");
  await title.press("Enter");
  await expect(page.getByRole("alert")).toHaveText(notSaved);
  await title.fill("Order seeds Friday");
  await expect.soft(page.getByRole("alert")).toHaveText(notSaved);
  await setWorkerOffline(context, false);
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Order seeds");
  await expect(title).toHaveValue("Order seeds Friday");
  await expect(title).toBeFocused();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await title.press("Escape");
  await expect(title).toHaveValue("Order seeds");
});

test("a title whose request fails after a later request was answered is sent again", async ({
  page,
}) => {
  const { reader, task } = await openedTask(page, "Stack stones");
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let failures = 1;
  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    if (route.request().method() !== "PATCH" || failures-- <= 0)
      return route.fallback();
    arrived.resolve();
    await held.promise;
    await route.abort();
  });
  await titleField(page).fill("Stack flat stones");
  await titleField(page).press("Enter");
  await arrived.promise;
  const later = page.waitForResponse(/\/api\/v1\/activity/);
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Activity" })
    .click();
  await (await later).finished();
  held.resolve();
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Stack flat stones");
});

test("a title that is refused or cannot be sent stays in the field with the reason", async ({
  page,
  context,
}) => {
  const { reader, task } = await openedTask(page, "Sweep the yard");
  const title = titleField(page);
  await refuseTitles(page, task);
  await title.fill("Sweep the back yard");
  await title.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Not allowed here");
  await expect(title).toHaveValue("Sweep the back yard");
  await page.unrouteAll({ behavior: "ignoreErrors" });

  await setWorkerOffline(context, true);
  await title.focus();
  await title.press("Enter");
  await expect(page.getByRole("alert")).toHaveText(notSaved);
  await expect(title).toHaveValue("Sweep the back yard");
  expect((await storedTask(reader, task)).title).toBe("Sweep the yard");

  await setWorkerOffline(context, false);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Sweep the back yard");
});

test("a title that someone else changed meanwhile is shown next to the typed one and only replaced on request, and another change to the task does not stop the save", async ({
  page,
}) => {
  const { api, reader, task, params } = await openedTask(page, "Stack wood");
  const title = titleField(page);

  await title.fill("Stack the wood");
  await api.request(updateTaskRoute, { params, body: { priority: 1 } });
  await title.press("Enter");
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Stack the wood");
  await expect(page.getByRole("alert")).toHaveCount(0);

  await title.fill("Stack the dry wood");
  await api.request(updateTaskRoute, { params, body: { title: "Burn wood" } });
  await title.press("Enter");
  const conflict = page.getByRole("alert");
  await expect(conflict).toContainText("The newer title: Burn wood");
  await expect(title).toHaveValue("Stack the dry wood");
  expect((await storedTask(reader, task)).title).toBe("Burn wood");
  await conflict.getByRole("button", { name: "Keep my title" }).click();
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Stack the dry wood");
  await expect(conflict).toHaveCount(0);

  await title.fill("Stack it");
  await api.request(updateTaskRoute, { params, body: { title: "Sell wood" } });
  await title.press("Enter");
  await conflict.getByRole("button", { name: "Use the newer title" }).click();
  await expect(title).toHaveValue("Sell wood");
  await expect(conflict).toHaveCount(0);
});

test("at 390 pixels a person edits and deletes their own comment, cannot edit or delete the comment of someone else, and the draft of a new comment stays as it is", async ({
  page,
}) => {
  await page.setViewportSize(narrow);
  const { reader, params } = await openedTask(page, "Prune", "Cut the **low**");
  await expect(articles(page)).toHaveCount(2);
  await articles(page)
    .first()
    .getByRole("button", { name: "Comment actions" })
    .click();
  await expect(page.getByRole("menuitem")).toHaveText(["Resolve thread"]);
  await page.keyboard.press("Escape");
  await expect(commentActions(page)).toHaveCount(1);
  await newComment(page).click();
  await page.keyboard.type("An unsent draft");

  await editComment(page);
  await expect(commentEditor(page).locator("strong")).toHaveText("low");
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" branches");
  await expectNoHorizontalScroll(page);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(articles(page).last()).toContainText("Cut the low");
  await expect(articles(page).last()).not.toContainText("branches");

  await editComment(page);
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" branches");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(commentEditor(page)).toHaveCount(0);
  await expect(articles(page).last()).toContainText("Cut the low branches");
  await expect(articles(page).last()).toContainText("Edited");
  await expect(articles(page).first()).not.toContainText("Edited");

  await chooseFrom(page, "Comment actions", "Delete…");
  const dialog = page.getByRole("dialog", { name: "Delete this comment?" });
  await expect(dialog).toContainText("says that the comment was deleted");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(commentActions(page)).toBeFocused();
  await chooseFrom(page, "Comment actions", "Delete…");
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(articles(page).last()).toContainText("The comment was deleted.");
  await expect(articles(page).last()).toBeFocused();
  await expect(commentActions(page)).toHaveCount(0);

  await page.reload();
  await expect(newComment(page)).toHaveText("An unsent draft");
  const { data } = await reader.api.request(getTaskTimelineRoute, { params });
  expect(
    data.flatMap((item) =>
      item.kind === "comment" ? [item.comment.body] : [],
    ),
  ).toEqual(["A comment of someone else.", ""]);
});

test("a comment edit that cannot be sent keeps its text with the reason", async ({
  page,
  context,
}) => {
  await openedTask(page, "Rake", "Rake leaves");
  await editComment(page);
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" today");
  await setWorkerOffline(context, true);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("alert")).toContainText("You're offline.");
  await expect(commentEditor(page)).toHaveText("Rake leaves today");
  await setWorkerOffline(context, false);
  await expect(page.getByText("You're offline.")).toHaveCount(1);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(articles(page).last()).toContainText("Rake leaves today");
});

test("by keyboard alone the title is renamed from the command menu, a comment is edited, and the task is archived and restored", async ({
  page,
}) => {
  const { reader, task } = await openedTask(page, "Plant", "Plant beans");
  const { keyboard } = page;
  await keyboard.press("ControlOrMeta+K");
  await keyboard.type("Rename task");
  await keyboard.press("Enter");
  await expect(titleField(page)).toBeFocused();
  await keyboard.press("ControlOrMeta+A");
  await keyboard.type("Plant c beans");
  await keyboard.press("Enter");
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Plant c beans");

  await commentActions(page).focus();
  await keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Edit…" })).toBeFocused();
  await keyboard.press("Enter");
  await expect(commentEditor(page)).toBeFocused();
  await keyboard.press("ControlOrMeta+End");
  await keyboard.type(" now");
  await keyboard.press("ControlOrMeta+Enter");
  await expect(commentEditor(page)).toHaveCount(0);
  await expect(articles(page).last()).toContainText("Plant beans now");
  await expect(articles(page).last()).toBeFocused();

  await keyboard.press("ControlOrMeta+K");
  await keyboard.type("Archive task");
  await keyboard.press("Enter");
  const restore = page.getByRole("button", { name: "Restore", exact: true });
  await expect(restore).toBeVisible();
  await restore.focus();
  await keyboard.press("Enter");
  await expect(restore).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  expect((await storedTask(reader, task)).archivedAt).toBeNull();
});

test("Archive task takes the task out of lists, its page still opens and says that it is archived, and Restore brings it back", async ({
  page,
}) => {
  const { api, reader, task, params, project } = await openedTask(
    page,
    "Dig a pond",
  );
  const list = `/teams/${project.key}`;
  const row = page.getByRole("link", { name: task.identifier });
  const notice = page.getByText("This task is archived.");
  await page.goto(list);
  await row.click();
  await expect(notice).toHaveCount(0);
  await chooseFrom(page, "Task actions", "Archive task");
  await expect(notice).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(list);
  await expect(row).toHaveCount(0);

  await page.goto(`/tasks/${task.identifier}`);
  await expect(notice).toBeVisible();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(notice).toHaveCount(0);
  const { data } = await reader.api.request(listTasksRoute, {
    query: { project: project.key },
  });
  expect(data.map(({ id }) => id)).toEqual([task.id]);

  await api.request(archiveTaskRoute, { params });
  await page.reload();
  await expect(notice).toBeVisible();
  await chooseFrom(page, "Task actions", "Restore task");
  await expect(notice).toHaveCount(0);
});

test("a saved title can be edited again while the lists are still being read", async ({
  page,
}) => {
  const { api, task } = await openedTask(page, "Tie beans");
  await api.request(createTaskRoute, {
    body: { projectId: task.projectId, parentId: task.id, title: "Find twine" },
  });
  await page.reload();
  await expect(page.getByRole("list", { name: "Sub-tasks" })).toContainText(
    "Find twine",
  );
  const title = titleField(page);
  const path = `**/api/v1/tasks/${task.identifier}`;
  const save = await holdFirst(page, "PATCH", path);
  await title.fill("Tie up beans");
  await title.press("Enter");
  await save.arrived;
  const lists = await holdFirst(page, "GET", "**/api/v1/tasks?**");
  save.release();
  await lists.arrived;
  await expect(title).toBeEditable();
  await expect(title).toHaveValue("Tie up beans");
  await title.fill("Tie up all beans");
  await title.press("Escape");
  await expect(title).toHaveValue("Tie up beans");
  lists.release();
});

test("a title is saved after the page was left, also when another change to the task came first", async ({
  page,
}) => {
  const { api, reader, task, params, project } = await openedTask(
    page,
    "Pick pears",
  );
  const save = await holdFirst(
    page,
    "PATCH",
    `**/api/v1/tasks/${task.identifier}`,
  );
  await titleField(page).fill("Pick ripe pears");
  await titleField(page).press("Enter");
  await save.arrived;
  await api.request(updateTaskRoute, { params, body: { priority: 1 } });
  await page
    .getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("link", { name: project.name })
    .click();
  await expect(page).toHaveURL(`/teams/${project.key}`);
  await expect(titleField(page)).toHaveCount(0);
  save.release();
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Pick ripe pears");
});

test("a refused or conflicting title is there again with its message after leaving the task and coming back, until it is given up", async ({
  page,
}) => {
  const { api, task, params, project } = await openedTask(page, "Dry herbs");
  const title = titleField(page);
  const alert = page.getByRole("alert");
  await refuseTitles(page, task);
  await title.fill("Dry the herbs");
  await leaveAndReturn(page, task, project);
  await expect(title).toHaveValue("Dry the herbs");
  await expect(alert).toContainText("Not allowed here");
  await page.unrouteAll({ behavior: "ignoreErrors" });

  await api.request(updateTaskRoute, { params, body: { title: "Sell herbs" } });
  await title.press("Enter");
  await expect(alert).toContainText("The newer title: Sell herbs");
  await leaveAndReturn(page, task, project);
  await expect(title).toHaveValue("Dry the herbs");
  await expect(alert).toContainText("The newer title: Sell herbs");
  await title.press("Escape");
  await leaveAndReturn(page, task, project);
  await expect(title).toHaveValue("Sell herbs");
  await expect(alert).toHaveCount(0);
});

test("a refused title is sent again by Enter or after a new edit, not by leaving the field or the page", async ({
  page,
}) => {
  const { task, project } = await openedTask(page, "Mow the lawn");
  const title = titleField(page);
  const alert = page.getByRole("alert");
  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") sent.push(request.postDataJSON().title);
  });
  await refuseTitles(page, task);
  await title.fill("Mow lawn");
  await title.press("Enter");
  await expect(alert).toContainText("Not allowed here");
  await leaveAndReturn(page, task, project);
  await expect(title).toHaveValue("Mow lawn");
  await expect(alert).toContainText("Not allowed here");
  await title.focus();
  await title.blur();
  expect(sent).toEqual(["Mow lawn"]);

  const again = await holdFirst(
    page,
    "PATCH",
    `**/api/v1/tasks/${task.identifier}`,
  );
  await title.press("Enter");
  await again.arrived;
  await expect.poll(() => sent).toEqual(["Mow lawn", "Mow lawn"]);
  await expect(alert).toHaveCount(0);
  again.release();
  await expect(alert).toContainText("Not allowed here");
  await title.fill("");
  await title.fill("Mow it");
  await expect(alert).toHaveCount(0);
  await title.blur();
  await expect.poll(() => sent).toEqual(["Mow lawn", "Mow lawn", "Mow it"]);
  await expect(alert).toContainText("Not allowed here");
});

test("a title confirmed while an earlier one is being refused is sent after it", async ({
  page,
}) => {
  const { task } = await openedTask(page, "Rake leaves");
  const title = titleField(page);
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") sent.push(request.postDataJSON().title);
  });
  await refuseTitles(page, task);
  const path = `**/api/v1/tasks/${task.identifier}`;
  const first = await holdFirst(page, "PATCH", path);
  await title.fill("Rake the leaves");
  await title.press("Enter");
  await first.arrived;
  await title.fill("Rake all leaves");
  await title.press("Enter");
  first.release();
  await expect.poll(() => sent).toEqual(["Rake the leaves", "Rake all leaves"]);
  await expect(page.getByRole("alert")).toContainText("Not allowed here");
  await expect(title).toHaveValue("Rake all leaves");
});

test("a title that was refused does not count as known when someone else sets it", async ({
  page,
}) => {
  const { api, reader, task, params } = await openedTask(page, "Trim roses");
  const title = titleField(page);
  await refuseTitles(page, task);
  await title.fill("Trim all roses");
  await title.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Not allowed here");
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await title.fill("Trim old roses");
  await api.request(updateTaskRoute, {
    params,
    body: { title: "Trim all roses" },
  });
  await title.press("Enter");
  await expect(page.getByRole("alert")).toContainText(
    "The newer title: Trim all roses",
  );
  expect((await storedTask(reader, task)).title).toBe("Trim all roses");
});

test("text typed while a comment edit is being saved stays in the open editor", async ({
  page,
}) => {
  await openedTask(page, "Feed hens", "Feed");
  const save = await holdFirst(page, "PATCH", "**/api/v1/comments/*");
  await editComment(page);
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" corn");
  await page.keyboard.press("ControlOrMeta+Enter");
  await save.arrived;
  await page.keyboard.type(" and oats");
  const saveButton = page.getByRole("button", { name: "Save" });
  await expect(saveButton).toBeDisabled();
  save.release();
  await expect(articles(page).last()).toContainText("Edited");
  await expect(saveButton).toBeEnabled();
  await expect(commentEditor(page)).toHaveText("Feed corn and oats");
  await saveButton.click();
  await expect(commentEditor(page)).toHaveCount(0);
  await expect(articles(page).last()).toContainText("Feed corn and oats");
});

test("a finished comment save leaves the focus in the comment box that the person went on to", async ({
  page,
}) => {
  await openedTask(page, "Wash pots", "Wash");
  const save = await holdFirst(page, "PATCH", "**/api/v1/comments/*");
  await editComment(page);
  await page.keyboard.type("Rinse, ");
  await page.keyboard.press("ControlOrMeta+Enter");
  await save.arrived;
  await newComment(page).click();
  await page.keyboard.type("Then");
  save.release();
  await expect(commentEditor(page)).toHaveCount(0);
  await expect(newComment(page)).toBeFocused();
  await page.keyboard.type(" dry");
  await expect(newComment(page)).toHaveText("Then dry");
});

test.describe("without the service worker", () => {
  test.use({ serviceWorkers: "block" });

  for (const recovery of ["reconnect", "Try again"]) {
    test(`a task keeps its text and place when the description editor cannot load and recovers with ${recovery}`, async ({
      page,
      context,
    }) => {
      await page.setViewportSize({ ...narrow, height: 465 });
      const css = "**/assets/markdown-editor-*.css";
      const script = "**/assets/markdown-editor-*.js";
      const format = "**/assets/format-*.js";
      const paths =
        recovery === "reconnect" ? [css, script] : [css, script, format];
      const release = Promise.withResolvers<void>();
      const asked = paths.map((asset) => page.waitForRequest(asset));
      let blocking = true;
      for (const asset of paths) {
        await page.route(asset, async (route) => {
          if (!blocking) return route.fallback();
          await release.promise;
          if (asset !== css || recovery === "reconnect")
            await route.abort("internetdisconnected");
          else await route.fallback();
        });
      }
      const { reader, task } = await openedTask(
        page,
        "Sort the shelf",
        undefined,
        "The **painted** boxes.",
      );
      await Promise.all(asked);
      const title = titleField(page);
      await title.fill("Sort the top shelf");
      if (recovery === "reconnect") await setWorkerOffline(context, true);
      release.resolve();
      const description = page.getByRole("region", { name: "Description" });
      const retry = description.getByRole("button", {
        name: "Try again loading the editor",
      });
      await expect(retry).toBeVisible();
      await expect(title).toHaveValue("Sort the top shelf");
      if (recovery === "reconnect")
        await expect(description.locator("strong")).toHaveText("painted");
      else await expect(description).toContainText("The **painted** boxes.");
      await expect(articles(page).first()).toContainText(
        "A comment of someone else.",
      );
      const status = page.getByRole("button", { name: /^Status:/ });
      await expect(status).toBeVisible();
      await expect(title).toBeFocused();

      blocking = false;
      if (recovery === "reconnect") {
        const comment = articles(page).first();
        await comment.scrollIntoViewIfNeeded();
        const commentTop = () =>
          comment.evaluate((element) => element.getBoundingClientRect().top);
        const top = await commentTop();
        expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
        await setWorkerOffline(context, false);
        await expect(descriptionField(page)).toHaveText("The painted boxes.");
        await expect
          .poll(async () => Math.abs((await commentTop()) - top))
          .toBeLessThanOrEqual(1);
      } else {
        await retry.click();
        await expect(descriptionField(page)).toHaveText("The painted boxes.");
      }
      await expect(title).toBeFocused();
      await expect(title).toHaveValue("Sort the top shelf");
      expect((await storedTask(reader, task)).title).toBe("Sort the shelf");
      expect(
        await page.evaluate(() =>
          Array.from(document.styleSheets).some(({ href }) =>
            /\/assets\/markdown-editor-[^/]+\.css$/.test(href ?? ""),
          ),
        ),
      ).toBe(true);
    });
  }

  test("a comment editor that loads late takes the focus when it appears", async ({
    page,
  }) => {
    await openedTask(page, "Coil hose", "Coil it");
    const chunk = await holdFirst(
      page,
      "GET",
      "**/assets/markdown-editor-*.js",
    );
    await page.reload({ waitUntil: "commit" });
    await chunk.arrived;
    await chooseFrom(page, "Comment actions", "Edit…");
    await expect(page.getByRole("button", { name: "Save" })).toBeVisible();
    await expect(commentEditor(page)).toHaveCount(0);
    chunk.release();
    await expect(commentEditor(page)).toBeFocused();
  });
});

test("keyboard priority saves keep focus and ignore repeated presses", async ({
  page,
}) => {
  await page.setViewportSize(narrow);
  const { task } = await openedTask(page, "Set a priority");
  const save = await holdFirst(
    page,
    "PATCH",
    `**/api/v1/tasks/${task.identifier}`,
  );
  const priority = page.getByRole("button", { name: /^Priority:/ });
  await priority.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "High" }).press("Enter");
  await save.arrived;
  try {
    await expect(priority).toBeFocused();
    await expect(priority).toHaveAttribute("aria-busy", "true");
    await expect(priority).toHaveAttribute("aria-disabled", "true");
    await expect(priority).toHaveCSS("opacity", "0.5");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Status:/ })).toBeEnabled();
  } finally {
    save.release();
  }
  await expect(priority).toHaveAccessibleName("Priority: High");
  await expect(priority).toBeEnabled();
  await expect(priority).toBeFocused();
});

test("a quick priority save stays opaque and a refused save clears the mark", async ({
  page,
}) => {
  const { task } = await openedTask(page, "Choose priority");
  const priority = page.getByRole("button", { name: /^Priority:/ });
  await priority.evaluate((button) => {
    const observer = new MutationObserver(() => {
      if (button.getAttribute("aria-busy") === "true") {
        button.setAttribute(
          "data-first-opacity",
          getComputedStyle(button).opacity,
        );
        observer.disconnect();
      }
    });
    observer.observe(button, {
      attributes: true,
      attributeFilter: ["aria-busy"],
    });
  });
  await chooseFrom(page, "Priority: No priority", "High");
  await expect(priority).toHaveAttribute("data-first-opacity", "1");
  await expect(priority).toHaveAccessibleName("Priority: High");
  await refuseTitles(page, task);
  await chooseFrom(page, "Priority: High", "Low");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(priority).toHaveAttribute("aria-busy", "false");
  await expect(priority).toBeEnabled();
  await expect(priority).toHaveAccessibleName("Priority: High");
});
