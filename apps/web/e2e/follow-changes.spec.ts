import { randomBytes } from "node:crypto";
import {
  archiveTaskRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  type UpdateTask,
  updateProjectRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

const nextQuestion = (page: Page) => page.clock.fastForward(5_000);

function questionsOf(page: Page) {
  const asked: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("changesOnly=true")) asked.push(request.url());
  });
  return asked;
}

async function setUp(page: Page) {
  const { api } = await workspace();
  const key = `F${randomBytes(3).toString("hex").toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Follow ${key}` },
  });
  const reader = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key },
  });
  const status = (name: string) => {
    const found = statuses.find((each) => each.name === name);
    if (!found) throw new Error(`No status ${name}`);
    return found.id;
  };
  const create = async (title: string, body: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title, ...body } as never,
      })
    ).task;
  const change = (ref: string, body: UpdateTask) =>
    api.request(updateTaskRoute, { params: { ref }, body });
  await page.clock.install();
  await signIn(page, reader.credentials);
  return { api, key, reader, status, create, change };
}

test("a task page shows another person's changes and keeps the comment being typed, its focus and its place", async ({
  page,
}) => {
  const { api, reader, status, create, change } = await setUp(page);
  const task = await create("Paint the fence", {
    description: Array.from({ length: 60 }, (_, line) => `Step ${line}`).join(
      "\n\n",
    ),
  });
  await page.goto(`/tasks/${task.identifier}`);
  const comment = page.getByRole("textbox", { name: "Comment", exact: true });
  await comment.click();
  await page.keyboard.type("Half a thou");
  const place = async () => (await comment.boundingBox())?.y ?? Number.NaN;
  const scrolled = await page.evaluate(() => window.scrollY);
  expect(scrolled).toBeGreaterThan(0);
  const before = await place();

  await change(task.identifier, {
    title: "Paint the gate",
    statusId: status("In Progress"),
    assigneeId: reader.user.id,
  });
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "The green paint is here." },
  });
  await nextQuestion(page);

  await expect(
    page.getByRole("heading", { name: "Paint the gate", level: 1 }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "Status: In Progress" }),
  ).toBeVisible();
  await expect(page.getByText("The green paint is here.")).toHaveCount(1);
  await expect(comment).toBeFocused();
  expect(Math.abs((await place()) - before)).toBeLessThan(3);
  await page.keyboard.type("ght");
  await expect(comment).toHaveText("Half a thought");
  await expect(
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Inbox 1 unread" }),
  ).toBeVisible();
});

for (const field of ["Comment", "Reply to Ada Admin"]) {
  test(`on a page at its top, a long comment that arrives leaves the field ${field} in view with its text and focus`, async ({
    page,
  }) => {
    const { api, create } = await setUp(page);
    const task = await create("Choose the paint");
    const post = (body: string) =>
      api.request(createCommentRoute, {
        params: { ref: task.identifier },
        body: { body },
      });
    const lines = (text: string) => Array(6).fill(text).join("\n\n");
    if (field !== "Comment") await post(lines("Which green?"));
    await page.goto(`/tasks/${task.identifier}`);
    const typing = page.getByRole("textbox", { name: field, exact: true });
    if (field !== "Comment")
      await page.getByRole("button", { name: field }).click();
    await typing.click();
    await page.keyboard.type("Half a thou");
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expect(typing).toBeInViewport({ ratio: 1 });

    for (const text of ["First coat", "Second coat", "Third coat"]) {
      if (field === "Comment") await post(lines(text));
      else
        await api.request(updateTaskRoute, {
          params: { ref: task.identifier },
          body: { description: lines(`${text}, and more`) },
        });
      await nextQuestion(page);
      await expect(page.getByText(text)).toHaveCount(6);
      await expect(typing).toBeInViewport({ ratio: 1 });
    }
    await expect(typing).toBeFocused();
    await page.keyboard.type("ght");
    await expect(typing).toHaveText("Half a thought");
  });
}

for (const layout of ["list", "board"]) {
  test(`a team ${layout} shows new, changed and archived tasks, and the focus follows a task that moves`, async ({
    page,
  }) => {
    const { api, key, status, create, change } = await setUp(page);
    const first = await create("Mow the lawn", { statusId: status("Todo") });
    const second = await create("Rake the leaves", {
      statusId: status("Todo"),
    });
    await create("Water the roses", { statusId: status("In Progress") });
    await page.goto(`/teams/${key}?view=${layout}`);
    const link = (name: string) => page.getByRole("link", { name });
    await link("Mow the lawn").focus();
    await change(first.identifier, { statusId: status("In Progress") });
    await api.request(archiveTaskRoute, {
      params: { ref: second.identifier },
    });
    await create("Trim the hedge", { statusId: status("Todo") });
    await nextQuestion(page);
    await expect(link("Trim the hedge")).toBeVisible();
    await expect(link("Rake the leaves")).toHaveCount(0);
    await expect(
      page
        .getByRole("region", { name: "In Progress" })
        .getByRole("link", { name: "Mow the lawn" }),
    ).toBeFocused();
  });
}

test("a team list that opens leaves out the focus on a notification about one of its tasks", async ({
  page,
}) => {
  const { key, reader, create } = await setUp(page);
  await create("Prune the hedge", { assigneeId: reader.user.id });
  await page.goto(`/teams/${key}?view=list`);
  const link = page
    .getByRole("main")
    .getByRole("link", { name: "Prune the hedge" });
  await expect(link).toBeVisible();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: /^Inbox/ })
    .click();
  const rows = page.getByRole("list", { name: "Notifications" });
  const notification = rows.getByRole("link", { name: "Prune the hedge" });
  await notification.focus();
  await expect(notification).toBeFocused();
  await page.goBack();
  await expect(rows).toHaveCount(0);
  await expect(link).toBeVisible();
  await expect(link).not.toBeFocused();
});

test("My tasks and the Inbox show an assignment by another person", async ({
  page,
}) => {
  const { reader, create, change } = await setUp(page);
  const mine = await create("Order the bricks");
  await page.goto("/my-tasks/assigned");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await change(mine.identifier, { assigneeId: reader.user.id });
  await nextQuestion(page);
  await expect(
    page.getByRole("main").getByRole("link", { name: "Order the bricks" }),
  ).toBeVisible();

  await page.goto("/inbox");
  const rows = page.getByRole("list", { name: "Notifications" });
  await expect(
    rows.getByRole("link", { name: "Order the bricks" }),
  ).toBeVisible();
  const next = await create("Order the sand");
  await change(next.identifier, { assigneeId: reader.user.id });
  await nextQuestion(page);
  await expect(
    rows.getByRole("link", { name: "Order the sand" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Inbox 2 unread" }),
  ).toBeVisible();
});

test("a dropped change check recovers on the next look while a server error waits", async ({
  page,
}) => {
  const { create } = await setUp(page);
  const task = await create("Check the invoices");
  const changes = (url: URL) => url.searchParams.get("changesOnly") === "true";
  const first = page.waitForResponse((response) =>
    changes(new URL(response.url())),
  );
  await page.goto(`/tasks/${task.identifier}`);
  await expect(
    page.getByRole("heading", { name: "Check the invoices" }),
  ).toBeVisible();
  await first;
  const settled = page.waitForResponse((response) =>
    changes(new URL(response.url())),
  );
  await nextQuestion(page);
  await settled;
  const offline = page
    .getByRole("status")
    .filter({ hasText: "You're offline" });
  await page.route(changes, (route) => route.abort("internetdisconnected"), {
    times: 1,
  });
  const dropped = page.waitForEvent("requestfailed", (request) =>
    changes(new URL(request.url())),
  );
  await nextQuestion(page);
  await dropped;
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(resolve)),
  );
  const recovered = page.waitForResponse(
    (response) => changes(new URL(response.url())) && response.ok(),
  );
  await nextQuestion(page);
  await recovered;
  await expect(offline).toBeHidden();

  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/comments") &&
      response.request().method() === "POST" &&
      response.ok(),
  );
  await page.getByRole("textbox", { name: "Comment", exact: true }).click();
  await page.keyboard.type("Ready to send");
  await page.keyboard.press("ControlOrMeta+Enter");
  await saved;
  await expect(page.getByText("Ready to send", { exact: true })).toBeVisible();

  const asked = questionsOf(page);
  await page.route(changes, (route) =>
    route.fulfill({ status: 503, json: {} }),
  );
  const serverError = page.waitForResponse(
    (response) => changes(new URL(response.url())) && response.status() === 503,
  );
  await nextQuestion(page);
  await (await serverError).finished();
  await nextQuestion(page);
  expect(asked).toHaveLength(1);
});

test("a change in another team leaves this team's task list alone", async ({
  page,
}) => {
  const { api, key, reader, create, change } = await setUp(page);
  const other = await api.request(createProjectRoute, {
    body: {
      key: `F${randomBytes(3).toString("hex").toUpperCase()}`,
      name: "Other team",
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: other.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: other.id, title: "Food order" },
  });
  await create("Supply order");
  const firstQuestion = page.waitForResponse((response) =>
    response.url().includes("changesOnly=true"),
  );
  await page.goto(`/teams/${key}?view=list`);
  const rows = page.getByRole("main");
  await expect(rows.getByRole("link", { name: "Supply order" })).toBeVisible();
  await firstQuestion;

  const list = (url: string) => {
    const request = new URL(url);
    return (
      request.pathname === "/api/v1/tasks" &&
      request.searchParams.get("project") === key
    );
  };
  const untilSettled = page.waitForResponse((response) => list(response.url()));
  await nextQuestion(page);
  await untilSettled;
  const requests: string[] = [];
  page.on("request", (request) => {
    if (list(request.url())) requests.push(request.url());
  });
  await change(task.identifier, { assigneeId: reader.user.id });
  await nextQuestion(page);
  await expect(
    page.getByRole("link", { name: "Inbox 1 unread" }),
  ).toBeVisible();
  expect(requests).toEqual([]);
});

test("an open menu stays open while its task moves, and the list shows the move after it closes", async ({
  page,
}) => {
  const { key, status, create, change } = await setUp(page);
  const task = await create("Sweep the yard", { statusId: status("Todo") });
  await page.goto(`/teams/${key}?view=list`);
  await page.getByRole("button", { name: "Priority: No priority" }).click();
  const menu = page.getByRole("menu", { name: "Priority" });
  await expect(menu).toBeVisible();
  await change(task.identifier, { statusId: status("In Progress") });
  const asked = questionsOf(page);
  await nextQuestion(page);
  await nextQuestion(page);
  await expect(menu).toBeVisible();
  expect(asked).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await nextQuestion(page);
  await expect(
    page
      .getByRole("region", { name: "In Progress" })
      .getByRole("link", { name: "Sweep the yard" }),
  ).toBeVisible();
});

test("the link field of the editor keeps its address while another person changes the description", async ({
  page,
}) => {
  const { create, change } = await setUp(page);
  const task = await create("Order the tiles", { description: "See the shop" });
  await page.goto(`/tasks/${task.identifier}`);
  const description = page.getByRole("textbox", { name: "Description" });
  await description.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+k");
  const address = page.getByLabel("Link", { exact: true });
  await address.fill("https://example.com/ti");
  await change(task.identifier, { description: "See the new shop" });
  const asked = questionsOf(page);
  await nextQuestion(page);
  await nextQuestion(page);
  await expect(address).toBeFocused();
  await expect(address).toHaveValue("https://example.com/ti");
  expect(asked).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(address).toHaveCount(0);
  await page.getByRole("textbox", { name: "Comment", exact: true }).click();
  await nextQuestion(page);
  await expect(description).toHaveText("See the new shop");
});

async function openDescription(page: Page, description: string) {
  const { api, create, change } = await setUp(page);
  const { identifier } = await create("Lay the path", { description });
  await page.goto(`/tasks/${identifier}`);
  const editor = page.getByRole("textbox", { name: "Description" });
  await editor.click();
  return {
    editor,
    comment: page.getByRole("textbox", { name: "Comment", exact: true }),
    saved: async () =>
      (await api.request(getTaskRoute, { params: { ref: identifier } }))
        .description,
    changeElsewhere: (text: string) =>
      change(identifier, { title: "Lay the new path", description: text }),
    arrived: () =>
      expect(
        page.getByRole("heading", { name: "Lay the new path", level: 1 }),
      ).toHaveCount(1),
  };
}

const switchWindow = (field: Locator) =>
  field.evaluate((element) => element.dispatchEvent(new FocusEvent("blur")));

test("the caret in the description stays when another person changes the text, and typing on leads to a choice", async ({
  page,
}) => {
  const { editor, saved, changeElsewhere, arrived } = await openDescription(
    page,
    "Sand gravel",
  );
  await expect(async () => {
    await page.keyboard.press("Home");
    for (const _ of "Sand ") await page.keyboard.press("ArrowRight");
    expect(await page.evaluate(() => getSelection()?.anchorOffset)).toBe(
      "Sand ".length,
    );
  }).toPass();
  await changeElsewhere("Bark");
  await nextQuestion(page);
  await arrived();
  await switchWindow(editor);
  await expect(editor).toBeFocused();
  await page.keyboard.type("and ");
  await expect(editor).toHaveText("Sand and gravel");
  await page.clock.fastForward(1_000);
  const choice = page
    .getByRole("region", { name: "Description" })
    .getByRole("alert");
  await expect(choice).toContainText("Bark");
  await expect(editor).toHaveText("Sand and gravel");
  expect(await saved()).toBe("Bark");
  await choice.getByRole("button", { name: "Keep my version" }).click();
  await expect.poll(saved).toBe("Sand and gravel");
});

test("the description shows another person's text once the focus leaves the editor and its toolbar", async ({
  page,
}) => {
  const { editor, comment, changeElsewhere, arrived } = await openDescription(
    page,
    "Sand gravel",
  );
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Alt+F10");
  const bold = page.getByRole("button", { name: "Bold" });
  await expect(bold).toBeFocused();
  await changeElsewhere("Bark");
  await nextQuestion(page);
  await arrived();
  await switchWindow(bold);
  await expect(bold).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText("Sand gravel");
  expect(await page.evaluate(() => `${getSelection()}`.trim())).toBe(
    "Sand gravel",
  );
  await comment.click();
  await expect(editor).toHaveText("Bark");
  await expect(comment).toBeFocused();
});

test("a half-typed link in the description stays when the page reads again on return to its window", async ({
  page,
}) => {
  const { editor, comment, changeElsewhere, arrived } = await openDescription(
    page,
    "Sand gravel",
  );
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+k");
  const address = page.getByLabel("Link", { exact: true });
  await address.fill("https://example.com/sa");
  await changeElsewhere("Bark");
  await switchWindow(address);
  await page.clock.fastForward(31_000);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await arrived();
  await expect(address).toBeFocused();
  await page.keyboard.type("nd");
  await expect(address).toHaveValue("https://example.com/sand");
  await expect(editor).toHaveText("Sand gravel");
  await comment.click();
  await expect(address).toHaveCount(0);
  await expect(editor).toHaveText("Bark");
});

test("the team settings keep a name being typed while another person changes the team's key", async ({
  page,
}) => {
  const { api, key, reader } = await setUp(page);
  await api.request(setProjectMemberRoute, {
    params: { key, actorId: reader.user.id },
    body: { role: "admin" },
  });
  await page.goto(`/teams/${key}/settings`);
  const name = page.getByLabel("Name", { exact: true }).first();
  await name.fill("Half a name");
  const asked = questionsOf(page);
  await api.request(updateProjectRoute, {
    params: { key },
    body: { key: `${key}X` },
  });
  await nextQuestion(page);
  await nextQuestion(page);
  await expect(name).toHaveValue("Half a name");
  expect(asked).toEqual([]);
});

test("a click below the description works while another person's longer text waits", async ({
  page,
}) => {
  const { editor, changeElsewhere, arrived } = await openDescription(
    page,
    "Sand gravel",
  );
  await changeElsewhere(
    Array.from({ length: 8 }, (_, line) => `Step ${line}`).join("\n\n"),
  );
  await nextQuestion(page);
  await arrived();
  await expect(editor).toHaveText("Sand gravel");
  await page.getByRole("button", { name: "Add sub-task" }).hover();
  await page.mouse.down();
  await expect(editor).not.toBeFocused();
  await page.evaluate(() => new Promise((done) => setTimeout(done)));
  await expect(editor).toHaveText("Sand gravel");
  await page.mouse.up();
  await expect(
    page.getByRole("textbox", { name: "Sub-task title" }),
  ).toBeFocused();
  await expect(editor).toContainText("Step 7");
});
