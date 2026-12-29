import {
  createAgentRoute,
  createTeamRoute,
  getTaskTimelineRoute,
  listTasksRoute,
  meRoute,
  setProjectMemberRoute,
  updateUserRoute,
} from "@resolay/schema";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import { answered } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, type Route, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function setUp() {
  const { api, project } = await workspace();
  const key = `H${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createTeamRoute, {
    body: { key, name: `Hand-offs ${key}`, visibility: "private" },
  });
  const me = await api.request(meRoute);
  const reader = await newReader(api, team);
  const agent = async () => {
    const created = await api.request(createAgentRoute, {
      body: {
        handle: `helper-${key.toLowerCase()}`,
        displayName: "Dispatch assistant",
      },
    });
    await api.request(setProjectMemberRoute, {
      params: { key, actorId: created.id },
      body: { role: "member" },
    });
    return created;
  };
  const visit = async (page: Page) => {
    await openSignedIn(page, api, `/teams/${key}`);
    await expect(page.getByRole("heading", { name: team.name })).toBeVisible();
  };
  return { api, project, team, me, reader, agent, visit };
}

async function compose(page: Page) {
  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "New task" });
  const title = dialog.getByRole("textbox", { name: "Title" });
  await expect(title).toBeFocused();
  return {
    dialog,
    title,
    delegate: dialog.getByRole("combobox", { name: "Delegate" }),
    note: dialog.getByRole("textbox", { name: "Hand-off note (optional)" }),
    create: dialog.getByRole("button", { name: "Create task", exact: true }),
  };
}

test("a person receives the hand-off and note in their Inbox from New task", async ({
  page,
  context,
}) => {
  const { api, project, team, me, reader, agent, visit } = await setUp();
  const helper = await agent();
  const outside = await newReader(api, project);
  const suspended = await newReader(api, team);
  await api.request(updateUserRoute, {
    params: { id: suspended.user.id },
    body: { deactivated: true },
  });
  await visit(page);
  const draft = await compose(page);
  const title = "Restock the delivery shelves";
  const note = "Check the packing list before starting.";
  await draft.title.fill(title);
  await expect(draft.delegate.locator("option")).toHaveText([
    "Delegate to…",
    `Delegate: ${reader.user.displayName}`,
    `Delegate: ${helper.displayName} · agent of ${me.displayName}`,
  ]);
  for (const person of [me, outside.user, suspended.user]) {
    await expect(
      draft.delegate.locator(`option[value="${person.id}"]`),
    ).toHaveCount(0);
  }
  await draft.delegate.selectOption(reader.user.id);
  await draft.note.fill(note);
  await draft.create.click();
  await expect(draft.dialog).toBeHidden();

  const inbox = await context.newPage();
  await openSignedIn(inbox, reader.api, "/inbox");
  const item = inbox
    .getByRole("list", { name: "Notifications" })
    .getByRole("link", { name: title });
  await expect(item).toContainText(`${me.displayName} delegated`);
  await expect(item).toContainText(note);
  await item.click();
  await expect(inbox.getByRole("region", { name: "Activity" })).toContainText(
    note,
  );
  const [task] = await api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  expect(task).toMatchObject({
    title,
    assigneeId: me.id,
    delegateId: reader.user.id,
  });
});

test("each task in a pasted list is handed to the agent with the note", async ({
  page,
  context,
}) => {
  const { api, team, me, agent, visit } = await setUp();
  const helper = await agent();
  const titles = ["Count the packages", "Label the packages"];
  const note = "Start with packages on the top shelf.";
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await visit(page);
  const draft = await compose(page);
  await page.evaluate(
    (text) => navigator.clipboard.writeText(text),
    titles.join("\n"),
  );
  await page.keyboard.press("ControlOrMeta+V");
  const create = draft.dialog.getByRole("button", { name: "Create 2 tasks" });
  await create.click();
  await draft.delegate.selectOption(helper.id);
  await expect(draft.delegate.locator(":checked")).toHaveText(/^Delegate: /);
  await draft.note.fill(note);
  await create.click();
  await expect(draft.dialog).toBeHidden();
  const tasks = await api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  expect(tasks.map(({ title }) => title).sort()).toEqual(titles);
  for (const task of tasks) {
    expect(task).toMatchObject({ delegateId: helper.id, assigneeId: me.id });
    const { data } = await api.request(getTaskTimelineRoute, {
      params: { ref: task.identifier },
      query: {},
    });
    expect(data).toContainEqual(
      expect.objectContaining({
        handoff: expect.objectContaining({ body: note }),
      }),
    );
  }
});

test("clearing a delegate hides the note and leaves it out of the request", async ({
  page,
}) => {
  const { reader, visit } = await setUp();
  await visit(page);
  const draft = await compose(page);
  await draft.title.fill("Count the empty shelves");
  await draft.delegate.selectOption(reader.user.id);
  await draft.note.fill("Use the stock list.");
  await draft.delegate.selectOption("");
  await expect(draft.note).toHaveCount(0);
  const created = answered(page, "POST", /^\/api\/v1\/tasks$/);
  await draft.create.click();
  const response = await created;
  expect(response.request().postDataJSON()).not.toHaveProperty("handoffNote");
  expect(response.request().postDataJSON()).not.toHaveProperty("delegateId");
  expect(response.status()).toBe(201);
});

test("the draft keeps a note through recipient changes, a failed send and reload until creation or discard", async ({
  page,
}) => {
  const { reader, agent, visit } = await setUp();
  const helper = await agent();
  const title = "Check the first shipment";
  const note = "Verify the shipping labels.";
  await visit(page);
  const draft = await compose(page);
  await draft.title.fill(title);
  await draft.delegate.selectOption(reader.user.id);
  await draft.note.fill(note);
  await draft.delegate.selectOption(helper.id);
  await expect(draft.note).toHaveText(note);
  await draft.dialog.getByRole("button", { name: "Cancel" }).click();
  await compose(page);
  await expect(draft.note).toHaveText(note);
  const failCreate = (route: Route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 500,
          contentType: "application/problem+json",
          json: { type: "about:blank", title: "Creation refused", status: 500 },
        })
      : route.fallback();
  await page.route("**/api/v1/tasks", failCreate);
  await draft.create.click();
  await expect(draft.dialog.getByRole("alert")).toContainText(
    "Creation refused",
  );
  await page.unroute("**/api/v1/tasks", failCreate);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await compose(page);
  await expect(draft.title).toHaveValue(title);
  await expect(draft.delegate).toHaveValue(helper.id);
  await expect(draft.note).toHaveText(note);

  await draft.dialog.getByRole("button", { name: "Create more" }).click();
  await expect(draft.title).toHaveValue("");
  await expect(draft.delegate).toHaveValue(helper.id);
  await expect(draft.note).toBeEmpty();
  await draft.note.fill("Discard these instructions.");
  await draft.dialog.getByRole("button", { name: "Discard" }).click();
  await compose(page);
  await draft.delegate.selectOption(reader.user.id);
  await expect(draft.note).toBeEmpty();
});

test("at 390 pixels a keyboard reaches the delegate, adds a mention to the note, and submits", async ({
  page,
}) => {
  const { reader, visit } = await setUp();
  await page.setViewportSize({ width: 390, height: 844 });
  await visit(page);
  const draft = await compose(page);
  await page.keyboard.type("Check the arrival time");
  await expect(draft.delegate).toBeEnabled();
  await moveFocusTo(page, "Tab", draft.delegate);
  await page.keyboard.press("ArrowDown");
  await expect(draft.delegate).toHaveValue(reader.user.id);
  await moveFocusTo(page, "Tab", draft.note);
  await expect(draft.note).toBeInViewport({ ratio: 1 });
  await expectNoHorizontalScroll(page);
  await page.keyboard.type(`@${reader.user.handle}`);
  await expect(
    draft.dialog.getByRole("listbox", { name: "Mentions" }).getByRole("option"),
  ).toContainText(reader.user.displayName);
  await page.keyboard.press("Enter");
  await page.keyboard.type("check the schedule.");
  const created = answered(page, "POST", /^\/api\/v1\/tasks$/);
  await page.keyboard.press("ControlOrMeta+Enter");
  const response = await created;
  expect(response.request().postDataJSON()).toMatchObject({
    delegateId: reader.user.id,
    handoffNote: `@${reader.user.handle} check the schedule.`,
  });
  expect(response.status()).toBe(201);
});
