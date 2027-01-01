import {
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  deleteCommentRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  removeProjectMemberRoute,
  updateCommentRoute,
  updateTaskRoute,
} from "@resolay/schema";
import {
  nextChangeCheck,
  returnToWindow,
  signedInApi,
  stopFollowingChanges,
  watchReads,
} from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, openWithoutChanges } from "./sign-in.ts";
import {
  expect,
  fromItsOwnAddress,
  type Page,
  type Response,
  test,
} from "./test.ts";

const monday = "Ship one box on Monday.";
const friday = "Ship one box on Friday.";
const two = "Ship two boxes on Monday.";
const three = "Ship three boxes on Monday.";
const changed = "The comment changed while you were editing.";

async function createOwnComment(inThread = false) {
  const { api } = await workspace();
  const key = `Q${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Edits ${key}`, visibility: "private" },
  });
  const reader = await newReader(api, team);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: `Pack the order ${key}` },
  });
  const params = { ref: task.identifier };
  const question = await api.request(createCommentRoute, {
    params,
    body: { body: "When does it ship?" },
  });
  const { id } = await reader.api.request(createCommentRoute, {
    params,
    body: { body: monday, parentId: inThread ? question.id : null },
  });
  const path = `/tasks/${task.identifier}`;
  const save = (body: string) =>
    reader.api.request(updateCommentRoute, { params: { id }, body: { body } });
  const stored = async () => {
    const { data } = await reader.api.request(getTaskTimelineRoute, { params });
    return data.flatMap((item) =>
      item.kind === "comment" && item.comment.id === id
        ? [item.comment.body]
        : [],
    )[0];
  };
  return { api, team, reader, id, path, save, stored, task };
}

async function ownComment(page: Page, inThread = false) {
  const setup = await createOwnComment(inThread);
  await page.clock.install();
  await openSignedIn(page, setup.reader.api, setup.path);
  return setup;
}

async function openForRemoteChanges(
  page: Page,
  { reader, path }: Awaited<ReturnType<typeof createOwnComment>>,
) {
  const reads = [`/api/v1${path}`, `/api/v1${path}/timeline`].map((pathname) =>
    watchReads(page, (request) => new URL(request.url()).pathname === pathname),
  );
  await openWithoutChanges(page, reader.api, path);
  const settled = () => Promise.all(reads.map((read) => read.settled()));
  const refresh = async () => {
    const now = await page.evaluate(() => Date.now());
    await page.clock.setFixedTime(now + 31_000);
    const answers = Promise.all(reads.map((read) => read.settled(read.next())));
    await returnToWindow(page);
    await answers;
  };
  return { settled, refresh };
}

const editor = (page: Page) =>
  page.getByRole("textbox", { name: "Edit comment" });

const own = (page: Page) =>
  page.getByRole("article").filter({ has: editor(page) });

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

const activity = (page: Page) => page.getByRole("region", { name: "Activity" });

async function startEdit(page: Page) {
  await page
    .getByRole("article")
    .last()
    .getByRole("button", { name: "Comment actions" })
    .click();
  await page.getByRole("menuitem", { name: "Edit…" }).click();
  await expect(editor(page)).toBeFocused();
}

test("a comment deleted elsewhere keeps the author's draft and keyboard place", async ({
  page,
  browser,
}) => {
  const setup = await createOwnComment();
  const { reader, id, api, path } = setup;
  const other = await signedInApi(reader.credentials);
  const { settled, refresh } = await openForRemoteChanges(page, setup);
  const draft = `**${two}**`;
  await startEdit(page);
  await editor(page).fill(two);
  await editor(page).press("ControlOrMeta+A");
  await editor(page).press("ControlOrMeta+B");
  await expect(editor(page).locator("strong")).toHaveText(two);
  await settled();
  await other.request(deleteCommentRoute, { params: { id } });
  await refresh();

  const entry = activity(page)
    .getByRole("article")
    .filter({ hasText: "The comment was deleted." });
  const discard = entry.getByRole("button", { name: "Discard", exact: true });
  await expect(entry).toContainText("Your unsaved text");
  await expect(entry.getByText(draft, { exact: true })).toBeVisible();
  await expect(entry).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(discard).toBeFocused();

  await page.reload();
  await expect(entry.getByText(draft, { exact: true })).toBeVisible();
  const observer = await browser.newPage();
  try {
    await openSignedIn(observer, api, path);
    await expect(activity(observer)).toContainText("The comment was deleted.");
    await expect(activity(observer)).not.toContainText("Your unsaved text");
  } finally {
    await observer.close();
  }
  await entry.focus();
  await page.keyboard.press("Tab");
  await expect(discard).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(discard).toHaveCount(0);
  await page.reload();
  await expect(entry).toBeVisible();
  await expect(entry).not.toContainText(draft);
});

test("a newer text alert takes focus after another edit elsewhere only when it had focus", async ({
  page,
}) => {
  const setup = await createOwnComment();
  const { reader, id, task } = setup;
  const other = await signedInApi(reader.credentials);
  const { settled, refresh } = await openForRemoteChanges(page, setup);
  const description = page.getByRole("region", { name: "Description" });
  const details = { params: { ref: task.identifier } };
  const saveDescription = (text: string) =>
    other.request(updateTaskRoute, { ...details, body: { description: text } });
  const saveComment = (body: string) =>
    other.request(updateCommentRoute, { params: { id }, body: { body } });
  const startDescription = async () => {
    await saveDescription(friday);
    await description.getByRole("textbox").fill(two);
    await description.getByRole("textbox").press("Tab");
  };
  await startEdit(page);
  await editor(page).fill(two);
  await settled();
  await saveComment(friday);
  await refresh();

  for (const [field, alert, save] of [
    [editor(page), own(page).getByRole("alert"), saveComment],
    [
      description.getByRole("textbox"),
      description.getByRole("alert"),
      saveDescription,
    ],
  ] as const) {
    if (save === saveDescription) {
      await settled();
      await startDescription();
    }
    await expect(alert).toContainText(friday);
    const use = alert.getByRole("button", { name: "Use the newer version" });
    await use.focus();
    if (save === saveDescription) {
      await settled();
      await other.request(updateTaskRoute, {
        ...details,
        body: { priority: 2 },
      });
      await refresh();
      await expect(use).toBeFocused();
    }
    await settled();
    await save(three);
    await refresh();
    await expect(alert).toContainText(three);
    await expect(alert).toBeFocused();
    await expect(alert).toContainText("changed again");
    await page.keyboard.press("Enter");
    await expect(field).toHaveText(two);
    await expect(alert).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(use).toBeFocused();

    await field.focus();
    await settled();
    await save(monday);
    await refresh();
    await expect(alert).toContainText(monday);
    await expect(field).toBeFocused();
    await expect(field).toHaveText(two);
    await use.press("Enter");
    await expect(field).toHaveText(monday);
  }
  expect(
    (await other.request(getTaskRoute, { ...details, query: {} })).description,
  ).toBe(monday);
});

const isSave = (response: Response) => response.request().method() === "PATCH";

async function holdSave(page: Page) {
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route(
    "**/api/v1/comments/*",
    async (route) => {
      arrived.resolve();
      await held.promise;
      await route.fallback();
    },
    { times: 1 },
  );
  return { arrived: arrived.promise, release: held.resolve };
}

async function visitMyTasks(page: Page) {
  if ((page.viewportSize()?.width ?? 0) < 768)
    await button(page, "Open navigation").click();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "My tasks" })
    .click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
}

for (const { choice, result } of [
  { choice: "Keep my version", result: two },
  { choice: "Use the newer version", result: friday },
]) {
  test(`an edit in one tab does not replace a correction saved in another: ${choice}`, async ({
    page,
    context,
  }) => {
    const { path, stored } = await ownComment(page);
    const other = await context.newPage();
    await other.goto(path);
    await startEdit(page);
    await editor(page).fill(two);
    await startEdit(other);
    await editor(other).fill(friday);
    await button(other, "Save").click();
    await expect(editor(other)).toHaveCount(0);
    await nextChangeCheck(page);

    await expect(own(page).getByRole("alert")).toContainText(changed);
    await expect(own(page).getByRole("alert")).toContainText(friday);
    await expect(editor(page)).toHaveText(two);
    await expect(button(page, "Save")).toBeDisabled();
    expect(await stored()).toBe(friday);

    await button(page, choice).click();
    if (choice === "Use the newer version") {
      await expect(editor(page)).toHaveText(friday);
      await expect(editor(page)).toBeFocused();
      await button(page, "Save").click();
    }
    await expect(editor(page)).toHaveCount(0);
    await expect(activity(page)).toContainText(result);
    expect(await stored()).toBe(result);
  });
}

test("a save that is refused before the page has read the newer text keeps the person's text and shows the newer one", async ({
  page,
}) => {
  const held = Promise.withResolvers<void>();
  using changes = { promise: held.promise, [Symbol.dispose]: held.resolve };
  await page.context().route(
    (url) =>
      url.pathname === "/api/v1/events" &&
      url.searchParams.get("changesOnly") === "true",
    async (route) => {
      if (route.request().method() === "GET") await changes.promise;
      await route.fallback();
    },
  );
  const { id, path, save, stored } = await ownComment(page);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await startEdit(page);
  await editor(page).fill(two);
  const reads = Promise.withResolvers<void>();
  let refused = false;
  let workerReadArrived = false;
  await page.context().route(`**/api/v1${path}/timeline`, async (route) => {
    if (route.request().method() === "GET") {
      if (refused) workerReadArrived ||= !!route.request().serviceWorker();
      await reads.promise;
    }
    await route.fallback();
  });
  try {
    await save(friday);
    const answer = page.waitForResponse((response) => {
      if (!isSave(response) || !response.url().endsWith(`/comments/${id}`))
        return false;
      refused = response.status() === 412;
      return true;
    });
    await button(page, "Save").click();
    expect((await answer).status()).toBe(412);
    await expect.poll(() => workerReadArrived).toBe(true);
    await expect(editor(page).filter({ visible: true })).toHaveText(two);
  } finally {
    reads.resolve();
  }
  await expect(own(page).getByRole("alert")).toContainText(friday);
  await expect(editor(page)).toHaveText(two);
  expect(await stored()).toBe(friday);
  await button(page, "Keep my version").click();
  await expect(editor(page)).toHaveCount(0);
  expect(await stored()).toBe(two);
});

test("an open editor without typed text shows a newer text, and saving then keeps it", async ({
  page,
}) => {
  const { save, stored } = await ownComment(page);
  await startEdit(page);
  await save(friday);
  await nextChangeCheck(page);
  await expect(editor(page)).toHaveText(friday);
  await expect(own(page).getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Before noon.");
  await button(page, "Save").click();
  await expect(editor(page)).toHaveCount(0);
  expect(await stored()).toBe(`${friday} Before noon.`);
});

for (const { place, inThread, width, height } of [
  { place: "a comment", inThread: false, width: 1440, height: 900 },
  { place: "a reply at 390 px", inThread: true, width: 390, height: 844 },
]) {
  test(`an unfinished edit of ${place} is there again after another page and a reload, until Cancel or Save`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const { save, stored } = await ownComment(page, inThread);
    await startEdit(page);
    await editor(page).fill(two);
    await visitMyTasks(page);
    await page.goBack();
    await expect(editor(page)).toHaveText(two);
    await expect(editor(page)).not.toBeFocused();
    await expect(
      page.getByRole("textbox", { name: "Comment", exact: true }),
    ).toHaveText("");
    await expect(page.getByRole("textbox", { name: /^Reply to/ })).toHaveCount(
      0,
    );

    await visitMyTasks(page);
    await save(friday);
    await page.goBack();
    await expect(editor(page)).toHaveText(two);
    await nextChangeCheck(page);
    await expect(own(page).getByRole("alert")).toContainText(friday);
    await page.reload();
    await expect(editor(page)).toHaveText(two);
    await expect(own(page).getByRole("alert")).toContainText(friday);
    await expectNoHorizontalScroll(page);

    await button(page, "Cancel").click();
    await expect(editor(page)).toHaveCount(0);
    await expect(page.getByRole("article").last()).toBeFocused();
    await page.reload();
    await expect(activity(page)).toContainText(friday);
    await expect(editor(page)).toHaveCount(0);

    await startEdit(page);
    await editor(page).fill(two);
    await page.reload();
    await expect(editor(page)).toHaveText(two);
    await button(page, "Save").click();
    await expect(editor(page)).toHaveCount(0);
    expect(await stored()).toBe(two);
    await page.reload();
    await expect(activity(page)).toContainText(two);
    await expect(editor(page)).toHaveCount(0);
  });
}

test("the newer text shows as plain text before its formatted view has loaded", async ({
  browser,
}) => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  await fromItsOwnAddress(context);
  const page = await context.newPage();
  const view = Promise.withResolvers<void>();
  await page.route("**/assets/markdown-view-*.js", async (route) => {
    await view.promise;
    await route.fallback();
  });
  const { save } = await ownComment(page);
  await startEdit(page);
  await editor(page).fill(two);
  await save(`${friday}\n\n**Ring** first.`);
  await nextChangeCheck(page);
  const alert = own(page).getByRole("alert");
  await expect(alert).toContainText(changed);
  await expect(alert).toContainText(friday);
  await expect(alert).toContainText("**Ring** first.");
  view.resolve();
  await expect(alert.locator("strong")).toHaveText("Ring");
  await context.close();
});

test("text typed during a save stays when the browser cannot store it", async ({
  page,
}) => {
  const { stored } = await ownComment(page);
  await startEdit(page);
  await editor(page).fill(two);
  await page.evaluate(() => {
    for (let size = 2 ** 23; size >= 1; size /= 2)
      for (let part = 0; part < 9; part += 1)
        try {
          sessionStorage.setItem(`full-${size}-${part}`, "x".repeat(size));
        } catch {
          break;
        }
  });
  const save = await holdSave(page);
  await button(page, "Save").click();
  await save.arrived;
  await editor(page).press("ControlOrMeta+End");
  await page.keyboard.type(" Before noon.");
  save.release();
  await expect(button(page, "Save")).toBeEnabled();
  await expect(editor(page)).toHaveText(`${two} Before noon.`);
  expect(await stored()).toBe(two);
  await button(page, "Save").click();
  await expect(editor(page)).toHaveCount(0);
  expect(await stored()).toBe(`${two} Before noon.`);
});

for (const cancelled of [true, false]) {
  test(`text typed during a save, after the person left and came back, ${cancelled ? "does not return once it is cancelled" : "stands on the saved text"}`, async ({
    page,
  }) => {
    await ownComment(page);
    await startEdit(page);
    await editor(page).fill(two);
    const save = await holdSave(page);
    await button(page, "Save").click();
    await save.arrived;
    await editor(page).fill(three);
    await visitMyTasks(page);
    if (cancelled) {
      await page.goBack();
      await expect(editor(page)).toHaveText(three);
      await button(page, "Cancel").click();
      await expect(editor(page)).toHaveCount(0);
      save.release();
      await expect(activity(page)).toContainText(two);
    } else {
      const answer = page.waitForResponse(isSave);
      save.release();
      await (await answer).finished();
      await page.goBack();
      await expect(activity(page)).toContainText("Edited");
    }
    await page.reload();
    await expect(activity(page)).toContainText("Edited");
    await expect(editor(page)).toHaveCount(cancelled ? 0 : 1);
    if (cancelled) return;
    await expect(editor(page)).toHaveText(three);
    await expect(button(page, "Save")).toBeEnabled();
    await expect(own(page).getByRole("alert")).toHaveCount(0);
  });
}

test("a text put back to the original is no unfinished edit", async ({
  page,
}) => {
  const { save } = await ownComment(page);
  await save("Ship __one__ box.");
  await page.reload();
  await startEdit(page);
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("!");
  await expect(editor(page)).toHaveText("Ship one box.!");
  await page.keyboard.press("Backspace");
  await expect(editor(page)).toHaveText("Ship one box.");
  await page.reload();
  await expect(activity(page)).toContainText("Ship one box.");
  await expect(editor(page)).toHaveCount(0);
});

test("Keep my version needs a text", async ({ page }) => {
  const { save } = await ownComment(page);
  const alert = own(page).getByRole("alert");
  const keep = button(page, "Keep my version");
  await startEdit(page);
  await editor(page).fill(two);
  await save(friday);
  await nextChangeCheck(page);
  await expect(alert).toContainText(friday);
  await editor(page).fill("");
  await expect(keep).toBeDisabled();
  await editor(page).fill(two);
  await expect(keep).toBeEnabled();
});

test("a press on Keep my version that began before a newer text came keeps nothing", async ({
  page,
}) => {
  const { save, stored } = await ownComment(page);
  const alert = own(page).getByRole("alert");
  const keep = button(page, "Keep my version");
  await startEdit(page);
  await editor(page).fill(two);
  await save(friday);
  await nextChangeCheck(page);
  await expect(alert).toContainText(friday);
  await keep.hover();
  await page.mouse.down();
  await save(three);
  await nextChangeCheck(page);
  await expect(alert).toContainText(three);
  await page.mouse.up();
  await expect(alert).toContainText(three);
  await expect(editor(page)).toHaveText(two);
  expect(await stored()).toBe(three);
  await keep.click();
  await expect(editor(page)).toHaveCount(0);
  expect(await stored()).toBe(two);
});

test("an unfinished edit stays for the same person and goes away when someone else signs in", async ({
  page,
}) => {
  const { api, team, reader, path } = await ownComment(page);
  const someone = await newReader(api, team);
  const signInHere = async ({ email, password }: typeof reader.credentials) => {
    await page.context().clearCookies();
    await page.reload();
    await expect(page).toHaveURL(/\/sign-in/);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await button(page, "Sign in").click();
    await expect(page).toHaveURL(path);
    await expect(activity(page)).toContainText("When does it ship?");
  };
  await startEdit(page);
  await editor(page).fill(two);
  await signInHere(reader.credentials);
  await expect(editor(page)).toHaveText(two);
  await signInHere(someone.credentials);
  await expect(editor(page)).toHaveCount(0);
  await signInHere(reader.credentials);
  await expect(editor(page)).toHaveCount(0);
});

test("after removal from the team the not found page keeps the unfinished edit", async ({
  page,
}) => {
  await stopFollowingChanges(page);
  const { api, team, reader } = await ownComment(page);
  await startEdit(page);
  await editor(page).fill(two);
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
  });
  await button(page, "Save").click();
  await expect(page.getByRole("textbox", { name: "Unsent edit" })).toHaveValue(
    two,
  );
});
