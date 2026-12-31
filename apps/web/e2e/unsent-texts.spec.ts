import {
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { breakGlassLink } from "./break-glass.ts";
import { admin, uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

async function openedTask(page: Page, asAdmin = false) {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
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
  await openSignedIn(
    page,
    asAdmin ? api : reader.api,
    `/tasks/${task.identifier}`,
  );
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

async function loseWrites(page: Page, loseAnswerAt?: string) {
  const key = "e2e-lose-task-writes";
  const block = ({ key, allow }: { key: string; allow?: string }) => {
    if (allow !== undefined) sessionStorage.setItem(key, allow);
    const fetch = window.fetch;
    window.fetch = async (input, init) => {
      const allowed = sessionStorage.getItem(key);
      const request = input instanceof Request ? input : null;
      const url = new URL(request?.url ?? String(input), location.href);
      const method = init?.method ?? request?.method ?? "GET";
      if (
        allowed === null ||
        url.origin !== location.origin ||
        !/^\/api\/v1\/tasks(?:\/|$)/.test(url.pathname) ||
        method.toUpperCase() === "GET"
      )
        return fetch(input, init);
      if (url.pathname === allowed) {
        sessionStorage.setItem(key, "");
        await fetch(input, init);
      }
      throw new TypeError("Failed to fetch");
    };
  };
  await page.addInitScript(block, { key });
  await page.evaluate(block, { key, allow: loseAnswerAt ?? "" });
  return () =>
    page.evaluate((key) => {
      sessionStorage.removeItem(key);
      window.dispatchEvent(new Event("online"));
    }, key);
}

test("texts that wait are counted in one line on every page, survive a reload, and are sent in the order written", async ({
  page,
}) => {
  const { task, stored, comments } = await openedTask(page);
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller !== null),
    )
    .toBe(true);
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
    `1. ${task.identifier} title · Mend the long fence`,
    `2. ${task.identifier} comment · Bring nails.`,
    `3. ${task.identifier} comment · And a hammer.`,
  ]);
  await waiting.getByRole("link", { name: task.identifier }).first().click();
  await expect(titleField(page)).toHaveValue("Mend the long fence");
  await expect(
    page.getByRole("region", { name: "Unsent comment" }),
  ).toContainText(["Bring nails.", "And a hammer."]);
  expect((await stored()).title).toBe(task.title);
  expect(await comments()).toEqual([]);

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

for (const lostAnswer of [false, true]) {
  test(`a comment on a task that moved out of reach ${lostAnswer ? "after its answer was lost" : "while offline"} keeps the text for a decision at 390 px`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { task, api, params, newTeam, comments } = await openedTask(page);
    const connect = await loseWrites(
      page,
      lostAnswer ? `/api/v1/tasks/${task.identifier}/comments` : undefined,
    );
    const text = "Written before the move.";
    if (!lostAnswer) {
      await expect(commentBox(page)).toBeEditable();
      await setWorkerOffline(context, true);
    }
    await comment(page, text);
    await expect(
      line(page, "1 change is waiting for the connection."),
    ).toBeVisible();
    const posted = lostAnswer ? [text] : [];
    expect(await comments()).toEqual(posted);
    if (lostAnswer) await page.goto("/my-tasks/assigned");
    const { id: projectId } = await newTeam();
    await api.request(updateTaskRoute, { params, body: { projectId } });
    const rejected = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/tasks/${task.identifier}/comments`),
    );
    await connect();
    if (!lostAnswer) await setWorkerOffline(context, false);
    expect((await rejected).status()).toBe(404);
    const decide = line(page, "1 change needs your decision.");
    await expect(decide).toBeVisible();
    if (!lostAnswer) await page.goto("/my-tasks/assigned");
    await decide.locator("summary").click();
    await expectNoHorizontalScroll(page);
    await decide.getByRole("link", { name: task.identifier }).click();
    await expect(
      page.getByRole("heading", { name: "Not found" }),
    ).toBeVisible();
    const unsent = page.getByRole("region", { name: "Unsent comment" });
    await expect(unsent).toContainText(text);
    await expect(unsent.getByRole("alert")).toContainText(
      lostAnswer
        ? "It’s unclear whether this text was sent."
        : "Your text was not sent.",
    );
    await expectNoHorizontalScroll(page);
    await unsent.getByRole("button", { name: "Discard" }).click();
    await expect(unsent).toHaveCount(0);
    await expect(decide).toHaveCount(0);
    expect(await comments()).toEqual(posted);
  });
}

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
  await page.unroute(path);
  const written: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") written.push(request.url());
  });
  await description.press("ControlOrMeta+z");
  await expect(description).toHaveText("");
  expect(await storedTexts(page)).toBeNull();
  await expect(alert).toHaveCount(0);
  await expect(decide).toHaveCount(0);
  await page.reload();
  await expect(titleField(page)).toHaveValue(task.title);
  await expect(description).toHaveText("");
  await expect(alert).toHaveCount(0);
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

function storedTexts(page: Page) {
  return page.evaluate(() => sessionStorage.getItem("resolay-unsent-texts"));
}

test("offline edits keep one description and warn if storage fills up", async ({
  page,
  context,
}) => {
  const { stored, task } = await openedTask(page);
  const description = page.getByRole("textbox", { name: "Description" });
  await expect(description).toBeEditable();
  await setWorkerOffline(context, true);
  const edit = async (text: string) => {
    await description.fill(text);
    await titleField(page).focus();
  };
  await edit("First");
  await expect(line(page, "1 change is waiting")).toBeVisible();
  await edit("Second");
  await expect.poll(() => storedTexts(page)).toContain("Second");
  expect.soft(await storedTexts(page)).not.toContain("First");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage && key === "resolay-unsent-texts")
        throw new DOMException("Storage is full", "QuotaExceededError");
      write.call(this, key, value);
    };
  });
  await edit("Third");
  const warning = page.getByText("This text is not saved in this browser.", {
    exact: false,
  });
  await expect(warning).toBeVisible();
  expect(await storedTexts(page)).toBeNull();
  await setWorkerOffline(context, false);
  await expect.poll(async () => (await stored()).description).toBe("Third");
  await expect(warning).toHaveCount(0);
  const held = await holdRefusal(
    page,
    "PATCH",
    `**/api/v1/tasks/${task.identifier}`,
  );
  await edit("Fourth");
  await held.arrived;
  try {
    await expect(warning).toBeVisible();
  } finally {
    held.release();
  }
});

test("the same person keeps a waiting comment through a sign-in link", async ({
  page,
  context,
}) => {
  const { comments } = await openedTask(page, true);
  const connect = await loseWrites(page);
  await comment(page, "Bring nails.");
  await expect(line(page, "1 change is waiting")).toBeVisible();
  await context.clearCookies();
  await page.goto(await breakGlassLink(admin.email));
  await page.getByRole("button", { name: /Sign in as/ }).click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expect(line(page, "1 change is waiting")).toBeVisible();
  await connect();
  await expect.poll(comments).toEqual(["Bring nails."]);
});

test("after Send again the same words can be posted as a new comment", async ({
  page,
}) => {
  const { task, comments } = await openedTask(page);
  const path = `**/api/v1/tasks/${task.identifier}/comments`;
  const refusal = await holdRefusal(page, "POST", path);
  await commentBox(page).fill("OK");
  await commentBox(page).press("ControlOrMeta+Enter");
  await refusal.arrived;
  await commentBox(page).fill("Another");
  refusal.release();
  const retry = page.getByRole("button", { name: "Send again" });
  await expect(retry).toBeVisible();
  await page.unroute(path);
  await retry.click();
  await expect.poll(comments).toEqual(["OK"]);
  await commentBox(page).fill("OK");
  await commentBox(page).press("ControlOrMeta+Enter");
  await expect.poll(comments).toEqual(["OK", "OK"]);
});
