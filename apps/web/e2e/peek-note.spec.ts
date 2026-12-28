import AxeBuilder from "@axe-core/playwright";
import {
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  problemMediaType,
  problemType,
  type Task,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import {
  expect,
  fetchFromItsOwnAddress,
  type Page,
  type Request,
  test,
} from "./test.ts";

test.use({ serviceWorkers: "block" });

async function team() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `N${suffix}`, name: `Kiln ${suffix}`, visibility: "private" },
  });
  const me = await newReader(api, project, `Vera ${suffix}`);
  const other = await newReader(api, project, `Otis ${suffix}`);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const planned = statuses.find(({ type }) => type === "unstarted");
  const handOver = async (title: string, handoffNote?: string) => {
    const { task } = await other.api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title,
        description: `About: ${title}`,
        statusId: planned?.id,
        assigneeId: me.user.id,
        ...(handoffNote && { handoffNote }),
      },
    });
    return task;
  };
  return { project, me, other, handOver };
}

const linkOf = (page: Page, task: Task) =>
  page.getByRole("main").getByRole("link", { name: task.identifier });
const peekAt = (page: Page, task: Task) =>
  page.getByRole("dialog", { name: `Peek at ${task.identifier}` });
const noteIn = (page: Page, task: Task) =>
  peekAt(page, task).getByRole("region", { name: "Handed to you" });
const commentsRead = (url: URL) =>
  url.searchParams.get("include") === "comments";
const taskOf = (request: Request) =>
  new URL(request.url()).pathname.split("/").at(-1);

test("Peek shows the whole note of the hand-off above the description, and a task without one looks as before", async ({
  page,
}) => {
  const { project, me, other, handOver } = await team();
  const asked = await handOver(
    "Choose the glaze",
    `**Blue or green?** See [the samples](https://example.test/s).\n\n${"One more line.\n\n".repeat(30)}Last line of the note.`,
  );
  const plain = await handOver("Sweep the floor");
  await other.api.request(createCommentRoute, {
    params: { ref: asked.identifier },
    body: { body: "The samples are dry" },
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  await linkOf(page, asked).focus();
  await page.keyboard.press("Space");
  const note = noteIn(page, asked);
  await expect(note).toContainText(
    `Handed to you by ${other.user.displayName}`,
  );
  await expect(note.getByRole("time")).toContainText("now");
  await expect(note.locator("strong")).toHaveText("Blue or green?");
  await expect(note).toContainText("Last line of the note.");
  await expect(note.getByRole("link")).toHaveCount(0);
  const latest = peekAt(page, asked).getByRole("region", {
    name: "Latest comment",
  });
  await expect(latest).toContainText("The samples are dry");
  const description = peekAt(page, asked).getByText("About: Choose the glaze");
  const [message, about, comment] = await boxesOf(note, description, latest);
  expect(message.y).toBeLessThan(about.y);
  expect(about.y).toBeLessThan(comment.y);
  const { violations } = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .analyze();
  expect(violations).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(note).toHaveCount(0);
  await expect(description).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(note).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(linkOf(page, asked)).toBeFocused();

  const read = page.waitForResponse((answer) =>
    commentsRead(new URL(answer.url())),
  );
  await linkOf(page, plain).focus();
  await expect(linkOf(page, plain)).toBeFocused();
  await page.keyboard.press("Space");
  await (await read).finished();
  await expect(
    peekAt(page, plain).getByText("About: Sweep the floor"),
  ).toBeVisible();
  await expect(peekAt(page, plain)).not.toContainText("Handed to you");
});

test("steps faster than the answers show each task its own note, once, with one request per task", async ({
  page,
}) => {
  const { project, me, handOver } = await team();
  for (const color of ["Red", "Green", "Blue"])
    await handOver(`${color} bowl`, `Note for the ${color} bowl`);
  await stopFollowingChanges(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSignedIn(page, me.api);
  const lists: string[] = [];
  const open = new Set<Request>();
  page.on("request", (request) => open.add(request));
  page.on("requestfailed", (request) => open.delete(request));
  page.on("requestfinished", (request) => {
    open.delete(request);
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === "/api/v1/tasks" && searchParams.has("project"))
      lists.push(request.url());
  });
  await page.goto(`/teams/${project.key}`);
  const links = page.locator("main a[data-row]");
  await expect(links).toHaveCount(3);
  const pageReadAhead = page.waitForResponse(/\/timeline$/);
  await links.first().focus();
  await pageReadAhead;
  await expect.poll(() => open.size).toBe(0);
  expect(lists).toHaveLength(1);
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  const asked: (string | undefined)[] = [];
  await page.route(commentsRead, async (route) => {
    const gate = gates[asked.push(taskOf(route.request())) - 1];
    await gate?.promise;
    await route.fallback();
  });
  const sent: string[] = [];
  page.on("request", (request) => sent.push(request.url()));
  await page.keyboard.press("Space");
  const heading = page.getByRole("dialog").getByRole("heading").first();
  const title = page.locator("[data-peek]");
  const names: string[] = [];
  const seen = async (count: number) => {
    await expect.poll(() => asked.length).toBe(count);
    await expect(heading).toBeFocused();
    names.push((await title.textContent()) ?? "");
  };
  await seen(1);
  await page.keyboard.press("j");
  await seen(2);
  await page.keyboard.press("j");
  await seen(3);
  const added = await page.getByRole("dialog").evaluateHandle((dialog) => {
    const regions: string[] = [];
    new MutationObserver((records) => {
      for (const { addedNodes } of records)
        for (const node of addedNodes)
          if ((node as Element).matches?.("[aria-label='Handed to you']"))
            regions.push(node.textContent ?? "");
    }).observe(dialog, { childList: true, subtree: true });
    return regions;
  });
  const notes = page.getByRole("region", { name: "Handed to you" });
  gates[0]?.resolve();
  gates[1]?.resolve();
  await expect(title).toHaveText(names[2] ?? "");
  await expect(notes).toHaveCount(0);
  gates[2]?.resolve();
  await expect(notes).toContainText(`Note for the ${names[2]}`);
  await expect(notes).toHaveCount(1);
  expect(await added.jsonValue()).toHaveLength(1);
  expect(new Set(asked).size).toBe(3);
  await page.keyboard.press("k");
  await seen(4);
  expect(names[3]).toBe(names[1]);
  await expect(notes).toHaveCount(0);
  gates[3]?.resolve();
  await expect(notes).toContainText(`Note for the ${names[1]}`);
  await expect(heading).toBeFocused();
  expect((await added.jsonValue()).length).toBe(2);
  const others = sent
    .map((each) => new URL(each))
    .filter(({ pathname }) => pathname.startsWith("/api/"))
    .filter(({ searchParams }) => !searchParams.has("changesOnly"))
    .filter((url) => !commentsRead(url));
  expect(others.map(({ pathname, search }) => pathname + search)).toEqual([]);
  expect(asked).toHaveLength(4);
});

test("an answer without the field and a refused one show no note", async ({
  page,
}) => {
  const { project, me, handOver } = await team();
  const task = await handOver("Fire the kiln", "Is 1,200 degrees right?");
  await stopFollowingChanges(page);
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  await linkOf(page, task).focus();
  await page.keyboard.press("Space");
  await expect(noteIn(page, task)).toContainText("Is 1,200 degrees right?");
  const again = async () => {
    await page.keyboard.press("Escape");
    await expect(linkOf(page, task)).toBeFocused();
    await page.clock.fastForward(31_000);
    await page.keyboard.press("Space");
    await expect(
      peekAt(page, task).getByText("About: Fire the kiln"),
    ).toBeVisible();
  };
  let mocking = true;
  await page.route(commentsRead, async (route) => {
    if (!mocking) return route.fallback();
    const response = await fetchFromItsOwnAddress(route, page.context());
    const { currentHandoff, ...json } = await response.json();
    expect(currentHandoff).toBeDefined();
    await route.fulfill({ response, json });
  });
  await again();
  await expect(noteIn(page, task)).toHaveCount(0);
  mocking = false;
  await again();
  await expect(noteIn(page, task)).toBeVisible();
  await page.route(commentsRead, (route) =>
    route.fulfill({
      status: 404,
      contentType: problemMediaType,
      json: { type: problemType("not-found"), title: "Not found", status: 404 },
    }),
  );
  await again();
  await expect(noteIn(page, task)).toHaveCount(0);
});
