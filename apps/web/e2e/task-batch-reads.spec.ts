import {
  createProjectRoute,
  createTaskRoute,
  type Task,
  updateTaskRoute,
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
  return { api, project, task, open };
}

const row = (page: Page, task: Task) =>
  page.locator(`main a[data-row][href="/tasks/${task.identifier}"]`);
const details = (task: Task) =>
  new RegExp(`^/api/v1/tasks/${task.identifier}$`);
const exactList = "/api/v1/tasks";

test("a row entering under a resting pointer waits for pointer movement", async ({
  page,
}) => {
  const { task, open } = await team(page);
  const shifted = await task("Packing tape");
  const focused = await task("Packing paper");
  await open();
  const readDetails: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path.startsWith(`${exactList}/`))
      readDetails.push(path);
  });

  await page.mouse.move(0, 0);
  await row(page, shifted).dispatchEvent("mouseover");
  const fromFocus = answered(page, "GET", details(focused));
  await row(page, focused).focus();
  await fromFocus;
  expect(
    readDetails.filter((path) => details(shifted).test(path)),
  ).toHaveLength(0);

  const fromPointer = answered(page, "GET", details(shifted));
  await row(page, shifted).hover();
  await fromPointer;
  expect(
    readDetails.filter((path) => details(shifted).test(path)),
  ).toHaveLength(1);
});

test("bulk archive waits for the last answer to read the list and Undo restores the saved rows", async ({
  page,
}) => {
  const { api, project, task, open } = await team(page);
  const first = await task("Glass");
  const second = await task("Cloth");
  const refused = await task("Paper");
  const other = await task("Books");
  const duringWrite = await task("Boxes");
  await open();
  await expect(row(page, duringWrite)).toBeVisible();
  const releases = new Map<string, PromiseWithResolvers<void>>(
    [first, second].map(
      ({ id }) => [id, Promise.withResolvers<void>()] as const,
    ),
  );
  const writes: string[] = [];
  const reads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() !== "GET") return;
    if (
      url.pathname === exactList &&
      url.searchParams.get("project") === project.key
    )
      reads.push("list");
    else if (
      details(other).test(url.pathname) ||
      details(duringWrite).test(url.pathname)
    )
      reads.push(url.pathname);
  });
  await page.route("**/api/v1/tasks/*/archive-state", async (route) => {
    if (
      route.request().method() !== "POST" ||
      !route.request().postDataJSON().archived
    )
      return route.fallback();
    const id = new URL(route.request().url()).pathname.split("/")[4] ?? "";
    writes.push(id);
    if (id === refused.id)
      return route.fulfill({
        status: 403,
        contentType: "application/problem+json",
        json: {
          type: "about:blank",
          title: "Forbidden",
          status: 403,
          detail: "This task could not be archived.",
        },
      });
    await releases.get(id)?.promise;
    await route.fallback();
  });

  try {
    for (const selected of [first, second, refused])
      await row(page, selected).press("x");
    await expect(page.getByText("3 selected", { exact: true })).toBeVisible();
    await row(page, other).hover();
    await page
      .getByRole("button", { name: "Archive", exact: true })
      .press("Enter");
    await expect
      .poll(() => [...writes].sort())
      .toEqual([first.id, second.id, refused.id].sort());
    releases.get(second.id)?.resolve();
    await expect(row(page, second)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await row(page, duringWrite).hover();
    await api.request(updateTaskRoute, {
      params: { ref: other.id },
      body: { title: "Books and folders" },
    });
    expect(reads).toEqual([]);

    releases.get(first.id)?.resolve();
    await expect(row(page, first)).toHaveCount(0);
    await expect(row(page, refused)).toBeVisible();
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "This task could not be archived." }),
    ).toBeVisible();
    await expect(row(page, other)).toContainText("Books and folders");
    expect(reads).toEqual(["list"]);

    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(row(page, first)).toBeVisible();
    await expect(row(page, second)).toBeVisible();
    await expect.poll(() => reads).toEqual(["list", "list"]);
  } finally {
    for (const release of releases.values()) release.resolve();
  }
});
