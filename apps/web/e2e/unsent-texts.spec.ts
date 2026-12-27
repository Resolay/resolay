import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

async function openedTask(page: Page) {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const newTeam = (key: string) =>
    api.request(createProjectRoute, {
      body: { key, name: `Waiting ${key}`, visibility: "private" },
    });
  const team = await newTeam(`W${suffix}`);
  const reader = await newReader(api, team);
  const title = `Mend the fence ${suffix}`;
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title },
  });
  const params = { ref: task.identifier };
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(titleField(page)).toHaveValue(title);
  return {
    api,
    team,
    reader,
    task,
    params,
    newTeam: () => newTeam(`V${suffix}`),
    stored: () => api.request(getTaskRoute, { params, query: {} }),
    comments: async () => {
      const { data } = await api.request(getTaskTimelineRoute, { params });
      return data
        .flatMap((item) => (item.kind === "comment" ? [item.comment] : []))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map(({ body }) => body);
    },
  };
}

const titleField = (page: Page) =>
  page.getByRole("textbox", { name: "Task title" });

const commentBox = (page: Page) =>
  page.getByRole("textbox", { name: "Comment", exact: true });

const line = (page: Page, text: string) =>
  page.getByRole("status").filter({ hasText: text });

async function comment(page: Page, text: string) {
  await commentBox(page).click();
  await page.keyboard.type(text);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(commentBox(page)).toHaveText("");
}

async function rename(page: Page, text: string) {
  await titleField(page).fill(text);
  await titleField(page).press("Enter");
}

const goToMyTasks = (page: Page) =>
  page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "My tasks" })
    .click();

async function loseWrites(page: Page) {
  let lost = true;
  await page.route("**/api/v1/tasks/**", (route) =>
    lost && route.request().method() !== "GET"
      ? route.abort()
      : route.fallback(),
  );
  return () => {
    lost = false;
    return page.evaluate(() => window.dispatchEvent(new Event("online")));
  };
}

test("texts that wait are counted in one line on every page, survive a reload, and are sent in the order written", async ({
  page,
}) => {
  const { task, stored, comments } = await openedTask(page);
  const connect = await loseWrites(page);
  await rename(page, "Mend the long fence");
  await comment(page, "Bring nails.");
  await comment(page, "And a hammer.");
  await goToMyTasks(page);
  const waiting = line(page, "3 changes are waiting for the connection.");
  await expect(waiting).toBeVisible();
  await page.reload();
  await expect(waiting).toBeVisible();
  await waiting.locator("summary").click();
  await expect(waiting.getByRole("listitem")).toHaveText([
    `${task.identifier} title`,
    `${task.identifier} comment`,
    `${task.identifier} comment`,
  ]);
  await waiting.getByRole("link", { name: task.identifier }).first().click();
  await expect(titleField(page)).toHaveValue("Mend the long fence");
  await expect(
    page.getByRole("region", { name: "Unsent comment" }),
  ).toContainText(["Bring nails.", "And a hammer."]);

  await connect();
  await expect(page.getByText("waiting for the connection")).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Unsent comment" }),
  ).toHaveCount(0);
  expect((await stored()).title).toBe("Mend the long fence");
  expect(await comments()).toEqual(["Bring nails.", "And a hammer."]);
});

test("a title that someone else changed while the person is on another page needs a decision, and the task asks for it", async ({
  page,
}) => {
  const { api, task, params, stored } = await openedTask(page);
  const connect = await loseWrites(page);
  await rename(page, "Mend the long fence");
  await goToMyTasks(page);
  await expect(
    line(page, "1 change is waiting for the connection."),
  ).toBeVisible();
  await api.request(updateTaskRoute, {
    params,
    body: { title: "Sell the fence" },
  });
  await connect();
  const decide = line(page, "1 change needs your decision.");
  await expect(decide).toBeVisible();
  await decide.locator("summary").click();
  await decide.getByRole("link", { name: task.identifier }).click();
  await expect(titleField(page)).toHaveValue("Mend the long fence");
  expect((await stored()).title).toBe("Sell the fence");
  await page.getByRole("button", { name: "Keep my title" }).click();
  await expect
    .poll(async () => (await stored()).title)
    .toBe("Mend the long fence");
  await expect(decide).toHaveCount(0);
});

test("a comment on a task that moved out of reach needs a decision, and its text is there to copy at 390 px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, task, params, newTeam, comments } = await openedTask(page);
  const connect = await loseWrites(page);
  await comment(page, "Written before the move.");
  await expect(
    line(page, "1 change is waiting for the connection."),
  ).toBeVisible();
  await page.goto("/my-tasks/assigned");
  const { id: projectId } = await newTeam();
  await api.request(updateTaskRoute, { params, body: { projectId } });
  await connect();
  const decide = line(page, "1 change needs your decision.");
  await decide.locator("summary").click();
  await expectNoHorizontalScroll(page);
  await decide.getByRole("link", { name: task.identifier }).click();
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  const unsent = page.getByRole("region", { name: "Unsent comment" });
  await expect(unsent).toContainText("Written before the move.");
  await expect(unsent.getByRole("alert")).toContainText(
    "Your text was not sent.",
  );
  await expectNoHorizontalScroll(page);
  await unsent.getByRole("button", { name: "Discard" }).click();
  await expect(unsent).toHaveCount(0);
  await expect(decide).toHaveCount(0);
  expect(await comments()).toEqual([]);
});

test("a comment that waits is neither shown to nor sent for a person who signs in from another tab", async ({
  page,
  context,
}) => {
  const { api, team, task, comments } = await openedTask(page);
  const next = await newReader(api, team);
  const connect = await loseWrites(page);
  await comment(page, "Only for me.");
  await expect(
    line(page, "1 change is waiting for the connection."),
  ).toBeVisible();
  await context.clearCookies();
  const otherTab = await context.newPage();
  await signIn(otherTab, next.credentials);
  await expect(page.getByText("Only for me.")).toHaveCount(0);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(titleField(page)).toHaveValue(task.title);
  await connect();
  await comment(page, "From the next person.");
  await expect(page.getByRole("region", { name: "Activity" })).toContainText(
    "From the next person.",
  );
  await expect(page.getByText("Only for me.")).toHaveCount(0);
  await expect(page.getByText(/waiting for the connection/)).toHaveCount(0);
  expect(await comments()).toEqual(["From the next person."]);
});

test("signing out removes a title that needs a decision", async ({ page }) => {
  const { reader, task } = await openedTask(page);
  await page.route(`**/api/v1/tasks/${task.identifier}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 500, body: "server error" })
      : route.fallback(),
  );
  await rename(page, "Mend the long fence");
  const decide = line(page, "1 change needs your decision.");
  await expect(decide).toBeVisible();
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(titleField(page)).toHaveValue(task.title);
  await expect(decide).toHaveCount(0);
});

async function holdRefusal(page: Page, method: string, path: string) {
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route(path, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    arrived.resolve();
    await held.promise;
    await route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: "urn:resolay:problem:forbidden",
        title: "Not allowed here",
        status: 403,
      },
    });
  });
  return { arrived: arrived.promise, release: held.resolve };
}

test("a refused description that the person takes back leaves nothing behind", async ({
  page,
}) => {
  const { task, stored } = await openedTask(page);
  const path = `**/api/v1/tasks/${task.identifier}`;
  const refusal = await holdRefusal(page, "PATCH", path);
  refusal.release();
  const description = page.getByRole("textbox", { name: "Description" });
  await description.click();
  await page.keyboard.type("Wrong");
  const alert = page.getByRole("alert");
  await expect(alert).toHaveText("Not allowed here");
  const decide = line(page, "1 change needs your decision.");
  await expect(decide).toBeVisible();
  await description.press("ControlOrMeta+a");
  await description.press("Delete");
  await expect(alert).toHaveCount(0);
  await expect(decide).toHaveCount(0);

  await page.unroute(path);
  const written: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") written.push(request.url());
  });
  await page.reload();
  await expect(titleField(page)).toHaveValue(task.title);
  await expect(description).toHaveText("");
  await goToMyTasks(page);
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expect(decide).toHaveCount(0);
  expect((await stored()).description).toBe("");
  expect(written).toEqual([]);
});

test("a title that is refused while the person types on shows the reason and keeps the typing", async ({
  page,
}) => {
  const { task } = await openedTask(page);
  const refusal = await holdRefusal(
    page,
    "PATCH",
    `**/api/v1/tasks/${task.identifier}`,
  );
  await rename(page, "Mend the long fence");
  await refusal.arrived;
  await titleField(page).fill("Mend the long fence today");
  refusal.release();
  await expect(page.getByRole("alert")).toHaveText("Not allowed here");
  await expect(titleField(page)).toHaveValue("Mend the long fence today");
});

for (const { how, box, listed } of [
  { how: "typed on", box: "Refused. More", listed: 0 },
  { how: "wrote another one", box: "Another", listed: 1 },
])
  test(`a comment that is refused after the person ${how} stands in one place with one alert`, async ({
    page,
  }) => {
    const { task } = await openedTask(page);
    const refusal = await holdRefusal(
      page,
      "POST",
      `**/api/v1/tasks/${task.identifier}/comments`,
    );
    await commentBox(page).click();
    await page.keyboard.type("Refused.");
    await page.keyboard.press("ControlOrMeta+Enter");
    await refusal.arrived;
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(box);
    refusal.release();
    const alert = page.getByRole("alert");
    const unsent = page.getByRole("region", { name: "Unsent comment" });
    await expect(alert).toHaveText("Not allowed here");
    await expect(commentBox(page)).toHaveText(box);
    await expect(unsent).toHaveCount(listed);
    await page.reload();
    await expect(commentBox(page)).toHaveText(box);
    await expect(unsent).toHaveCount(listed);
  });

test("a waiting comment cannot be discarded while it is being sent", async ({
  page,
}) => {
  const { task, comments } = await openedTask(page);
  const connect = await loseWrites(page);
  await comment(page, "Bring nails.");
  const unsent = page.getByRole("region", { name: "Unsent comment" });
  const discard = unsent.getByRole("button", { name: "Discard" });
  await expect(discard).toBeEnabled();
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route(
    `**/api/v1/tasks/${task.identifier}/comments`,
    async (route) => {
      arrived.resolve();
      await held.promise;
      await route.fallback();
    },
  );
  await connect();
  await arrived.promise;
  await expect(discard).toBeDisabled();
  held.resolve();
  await expect(unsent).toHaveCount(0);
  expect(await comments()).toEqual(["Bring nails."]);
});
