import {
  createProjectRoute,
  createTaskRoute,
  type Task,
} from "@resolay/schema";
import { answered, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function team(page: Page) {
  const { api } = await workspace();
  const project = await api.request(createProjectRoute, {
    body: {
      key: `B${uniqueSuffix().toUpperCase()}`,
      name: "Packing room",
      visibility: "private",
    },
  });
  const reader = await newReader(api, project);
  const task = async (title: string) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title },
      })
    ).task;
  const open = async () => {
    await stopFollowingChanges(page);
    await openSignedIn(page, reader.api, `/teams/${project.key}`);
  };
  return { project, task, open };
}

const row = (page: Page, task: Task) =>
  page.locator(`main a[data-row][href="/tasks/${task.identifier}"]`);
const details = (task: Task) =>
  new RegExp(`^/api/v1/tasks/${task.identifier}$`);
const listPath = "/api/v1/tasks";

test("a row entering under a resting pointer waits for movement", async ({
  page,
}) => {
  const { task, open } = await team(page);
  const shifted = await task("Packing tape");
  const focused = await task("Packing paper");
  const penned = await task("Packing labels");
  await open();
  const readDetails: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && details(shifted).test(path))
      readDetails.push(path);
  });

  await page.mouse.move(0, 0);
  await row(page, shifted).dispatchEvent("mouseover");
  const fromFocus = answered(page, "GET", details(focused));
  await row(page, focused).focus();
  await fromFocus;
  expect(readDetails).toHaveLength(0);

  const fromMouse = answered(page, "GET", details(shifted));
  await row(page, shifted).hover();
  await fromMouse;
  expect(readDetails).toHaveLength(1);

  const fromPen = answered(page, "GET", details(penned));
  await row(page, penned).dispatchEvent("pointermove", {
    pointerType: "pen",
    movementX: 4,
  });
  await fromPen;
});

test("ten task writes refresh the visible list once after the last answer", async ({
  page,
}) => {
  const { project, task, open } = await team(page);
  const held = await task("Glass");
  const archived = [held];
  for (let number = 1; number < 10; number++)
    archived.push(await task(`Box ${number}`));
  const duringSelection = await task("Packing tape");
  const duringWrite = await task("Packing labels");
  const focusedDuringWrite = await task("Packing paper");
  await page.clock.install();
  await open();
  await expect(row(page, duringWrite)).toBeVisible();
  const release = Promise.withResolvers<void>();
  const list = (url: URL) =>
    url.pathname === listPath &&
    url.searchParams.get("project") === project.key;
  let listReads = 0;
  let archiveWrites = 0;
  const detailReads: string[] = [];
  const watched = [duringSelection, duringWrite, focusedDuringWrite].map(
    details,
  );
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname.endsWith("/archive-state"))
      archiveWrites++;
    if (request.method() !== "GET") return;
    if (list(url)) listReads++;
    if (watched.some((path) => path.test(url.pathname)))
      detailReads.push(url.pathname);
  });
  await page.route(
    `**/api/v1/tasks/${held.id}/archive-state`,
    async (route) => {
      await release.promise;
      await route.fallback();
    },
  );

  try {
    for (const selected of archived) await row(page, selected).press("x");
    await expect(page.getByText("10 selected", { exact: true })).toBeVisible();
    await row(page, duringSelection).hover();
    await page
      .getByRole("button", { name: "Archive", exact: true })
      .press("Enter");
    await expect(page.getByText("1 selected", { exact: true })).toBeVisible();
    await expect(row(page, held)).toBeVisible();
    expect(archiveWrites).toBe(10);
    await page.keyboard.press("Escape");
    await expect(page.getByText("1 selected", { exact: true })).toHaveCount(0);
    await row(page, duringWrite).hover();
    await row(page, focusedDuringWrite).focus();
    await page.clock.fastForward(100);
    expect(detailReads).toEqual([]);
    expect(listReads).toBe(0);

    const refreshed = page.waitForResponse(
      (response) => list(new URL(response.url())) && response.ok(),
    );
    release.resolve();
    await (await refreshed).finished();
    await expect(row(page, held)).toHaveCount(0);
    expect(listReads).toBe(1);
  } finally {
    release.resolve();
  }
});
