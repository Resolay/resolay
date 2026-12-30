import {
  archiveTaskRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block" });

const archiveState = "**/api/v1/tasks/*/archive-state";

async function teamWith(page: Page, count: number) {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `U${suffix}`, name: `Inlet ${suffix}`, visibility: "private" },
  });
  const me = await newReader(api, project, `Runa ${suffix}`);
  const mate = await newReader(api, project, `Olav ${suffix}`);
  const tasks: Task[] = [];
  for (let index = 1; index <= count; index += 1) {
    const body = { projectId: project.id, title: `Coil rope ${index}` };
    tasks.push((await api.request(createTaskRoute, { body })).task);
  }
  const archived = async () => {
    const read = ({ id }: Task) =>
      api.request(getTaskRoute, { params: { ref: id }, query: {} });
    return (await Promise.all(tasks.map(read))).map(
      ({ archivedAt }) => archivedAt !== null,
    );
  };
  await openSignedIn(page, me.api);
  await stopFollowingChanges(page);
  await page.goto(`/teams/${project.key}`);
  await expect(links(page)).toHaveCount(count);
  return { mate, tasks, archived };
}

const links = (page: Page) => page.locator("main a[data-row]");
const linkOf = (page: Page, task?: Task) =>
  page.locator(`main a[data-row][href="/tasks/${task?.identifier}"]`);
const notice = (page: Page) =>
  page
    .getByRole("status")
    .filter({ hasText: /^(Task archived|Archived|Restored) / });
const undoButton = (page: Page) =>
  page.getByRole("button", { name: "Undo", exact: true });
const archiveButton = (page: Page) =>
  page.getByRole("button", { name: "Archive", exact: true });

async function selectAll(page: Page) {
  await links(page).first().focus();
  await page.keyboard.press("Control+a");
}

test("with the keyboard alone, tasks that someone else archived or changed are counted and stay as they are, and a refused row that stays keeps its check mark", async ({
  page,
}) => {
  const { mate, tasks, archived } = await teamWith(page, 5);
  const [first, second, raised] = tasks as [Task, Task, Task];
  const raise = ({ id }: Task) =>
    mate.api.request(updateTaskRoute, {
      params: { ref: id },
      body: { priority: 1 },
    });
  await mate.api.request(archiveTaskRoute, { params: { ref: first.id } });
  await selectAll(page);
  await raise(raised);
  await archiveButton(page).press("Enter");
  await expect(notice(page)).toContainText("Archived 3 of 5 tasks");
  await expect(page.getByRole("alert")).toContainText(
    /^2 of 5 tasks not changed \(/,
  );
  await page
    .getByRole("alert")
    .getByRole("button", { name: "Dismiss" })
    .click();
  await expect(notice(page)).toContainText("Archived 3 of 5 tasks");
  await expect(links(page)).toHaveCount(1);
  await expect(
    page.getByRole("checkbox", { name: `Select ${raised.identifier}` }),
  ).toBeChecked();
  expect(await archived()).toEqual([true, true, false, true, true]);
  await raise(second);

  await page.keyboard.press("Control+z");
  await expect(notice(page)).toHaveText(
    "Restored 2 of 3. One changed or is unavailable.",
  );
  await expect(undoButton(page)).toHaveCount(0);
  await expect(links(page)).toHaveCount(3);
  expect(await archived()).toEqual([true, true, false, false, false]);
});

test("Ctrl+Z before the answers restores one task that the command menu archived", async ({
  page,
}) => {
  const { tasks, archived } = await teamWith(page, 2);
  const [task] = tasks;
  const held: (() => void)[] = [];
  const sent: unknown[] = [];
  await page.route(archiveState, async (route) => {
    sent.push(route.request().postDataJSON());
    if (sent.length === 1)
      await new Promise<void>((resolve) => held.push(resolve));
    await route.fallback();
  });
  await linkOf(page, task).press("x");
  await page.keyboard.press("Control+k");
  await page.keyboard.type("Archive");
  await page.getByRole("option", { name: "Archive", exact: true }).click();
  await expect.poll(() => held.length).toBe(1);
  await page.keyboard.press("Control+z");
  expect(sent).toEqual([{ archived: true }]);
  held[0]?.();
  await expect
    .poll(() => sent)
    .toEqual([{ archived: true }, { archived: false }]);
  await expect.poll(archived).toEqual([false, false]);
  await expect(links(page)).toHaveCount(2);
  await expect(undoButton(page)).toHaveCount(0);
});

test("an archive whose answer is lost is sent again with the same key, and Undo restores it", async ({
  page,
}) => {
  const { tasks, archived } = await teamWith(page, 1);
  const keys: (string | undefined)[] = [];
  await page.route(archiveState, async (route) => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length > 1) return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await linkOf(page, tasks[0]).press("x");
  await archiveButton(page).click();
  await expect(notice(page)).toContainText(
    `Task archived · ${tasks[0]?.identifier}`,
  );
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  await undoButton(page).click();
  await expect(links(page)).toHaveCount(1);
  expect(await archived()).toEqual([false]);
});

test("at 390 pixels the notice fits, and Undo brings the rows back with the focus on the first, whichever was answered first", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { tasks, archived } = await teamWith(page, 3);
  await selectAll(page);
  const order = await links(page).evaluateAll((rows) =>
    rows.map((row) => row.getAttribute("href")),
  );
  const first = tasks.find(({ identifier }) => order[0]?.endsWith(identifier));
  const others = Promise.withResolvers<void>();
  const archiveRead = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const releaseRestore = Promise.withResolvers<void>();
  let answers = 0;
  await page.route(
    (url) => url.pathname === "/api/v1/tasks",
    async (route) => {
      const response = await route.fetch();
      archiveRead.resolve();
      await releaseRead.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.route(archiveState, async (route) => {
    const isFirst = route.request().url().includes(`/${first?.id}/`);
    if (!route.request().postDataJSON().archived) {
      const response = await route.fetch();
      await releaseRestore.promise;
      await route.fulfill({ response });
      return;
    }
    if (isFirst) await others.promise;
    await route.fulfill({ response: await route.fetch() });
    if (!isFirst) answers += 1;
    if (answers === 2) others.resolve();
  });
  try {
    await archiveButton(page).click();
    await expect(notice(page)).toContainText("Archived 3 tasks");
    await expect(links(page)).toHaveCount(0);
    await archiveRead.promise;
    const box = await notice(page).boundingBox();
    expect(box?.x).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
    await undoButton(page).click();
    await expect(undoButton(page)).not.toBeFocused();
    const refreshed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/v1/tasks",
    );
    releaseRead.resolve();
    expect(await (await refreshed).finished()).toBeNull();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(resolve)),
    );
  } finally {
    releaseRead.resolve();
    releaseRestore.resolve();
  }
  await expect(links(page)).toHaveCount(3);
  await expect(page.locator(`main a[href="${order[0]}"]`)).toBeFocused();
  await expect(notice(page)).toHaveCount(0);
  expect(await archived()).toEqual(tasks.map(() => false));
});

test("after Undo fails offline on another page, the notice keeps Undo once the connection is back", async ({
  page,
}) => {
  const { tasks, archived } = await teamWith(page, 1);
  await linkOf(page, tasks[0]).press("x");
  await archiveButton(page).click();
  await undoButton(page).focus();
  await page.evaluate(() =>
    document.querySelector<HTMLElement>('a[href^="/my-tasks"]')?.click(),
  );
  await expect(page).toHaveURL(/\/my-tasks/);
  await setWorkerOffline(page.context(), true);
  await undoButton(page).press("Enter");
  await expect(notice(page)).toContainText("You're offline.");
  await undoButton(page).focus();
  await setWorkerOffline(page.context(), false);
  await expect(notice(page)).not.toContainText("You're offline.");
  await undoButton(page).press("Enter");
  await expect.poll(archived).toEqual([false]);
  await expect(notice(page)).toHaveCount(0);
});
