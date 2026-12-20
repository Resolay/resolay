import { randomBytes } from "node:crypto";
import {
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskTimelineRoute,
  listNotificationsRoute,
  loginRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { admin, serverUrl } from "./instance.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const offlineMessage = "You're offline. Showing saved data.";

function skipWhereOfflineBypassesTheWorker(browserName: string) {
  test.skip(
    browserName === "firefox",
    "Under context.setOffline(true), Playwright's Firefox fails the page's requests itself, with NetworkError or NS_ERROR_OFFLINE, even when the service worker holds a saved answer for them, so the worker never gets to answer",
  );
}

function untilControlled(page: Page) {
  return page.waitForFunction("navigator.serviceWorker.controller !== null");
}

async function signInWithTheWorker(
  page: Page,
  credentials: { email: string; password: string },
) {
  await page.goto("/sign-in");
  await untilControlled(page);
  await signIn(page, credentials);
}

function offlineBanner(page: Page) {
  return page.getByRole("status").filter({ hasText: offlineMessage });
}

function savedOutsideTheAppShell(page: Page): Promise<string[]> {
  return page.evaluate<string[]>(`(async () => {
    const paths = [];
    for (const name of await caches.keys()) {
      for (const request of await (await caches.open(name)).keys()) {
        paths.push(new URL(request.url).pathname);
      }
    }
    return paths.filter((path) => path !== "/index.html" && !path.startsWith("/assets/"));
  })()`);
}

async function readerHolding(title: string): Promise<Reader> {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title },
  });
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { assigneeId: reader.user.id },
  });
  await expect
    .poll(
      async () =>
        (
          await reader.api.requestAll(listNotificationsRoute, {
            query: { limit: 200 },
          })
        ).map(({ task }) => task.title),
      { timeout: 15_000 },
    )
    .toEqual([title]);
  return reader;
}

async function newTask(title: string) {
  const { api, project } = await workspace();
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title },
  });
  return task;
}

const installIcons = [
  { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
  { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  {
    src: "/icon-maskable-512.png",
    sizes: "512x512",
    type: "image/png",
    purpose: "maskable",
  },
];

test("the production build serves an installable app: a manifest with its icons, and a revalidated service worker that precaches the hashed assets", async ({
  page,
  request,
}) => {
  const manifest = await request.get("/manifest.webmanifest");
  expect(manifest.headers()["content-type"]).toMatch(
    /^application\/manifest\+json/,
  );
  expect(await manifest.json()).toMatchObject({
    name: "Resolay",
    short_name: "Resolay",
    start_url: "/",
    scope: "/",
    display: "standalone",
    icons: installIcons,
  });
  for (const icon of [
    ...installIcons,
    { src: "/apple-touch-icon.png", sizes: "180x180" },
  ]) {
    const png = await (await request.get(icon.src)).body();
    expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`).toBe(icon.sizes);
  }

  const worker = await request.get("/sw.js");
  expect(worker.headers()["content-type"]).toMatch(/^text\/javascript/);
  expect(worker.headers()["cache-control"]).toBe("no-cache");
  const entry = (await (await request.get("/")).text()).match(
    /\/assets\/index-[\w-]+\.js/,
  )?.[0];
  expect(entry).toBeDefined();
  expect(await worker.text()).toContain(entry);

  await page.goto("/sign-in");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
    "href",
    "/manifest.webmanifest",
  );
  await untilControlled(page);
  expect(
    await page.evaluate<boolean>(
      `caches.match(${JSON.stringify(entry)}).then((saved) => saved !== undefined)`,
    ),
  ).toBe(true);
});

test("the browser parses the manifest the sign-in page links to without errors", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "The browser's own manifest parse diagnostics are read through Page.getAppManifest, and Playwright opens Chrome DevTools Protocol sessions only on Chromium",
  );
  await page.goto("/sign-in");
  const chromium = await page.context().newCDPSession(page);
  expect(await chromium.send("Page.getAppManifest", {})).toMatchObject({
    url: new URL("/manifest.webmanifest", serverUrl).href,
    errors: [],
  });
});

test("after one online visit, My tasks and the Inbox open offline with their saved lists under the offline banner, which goes away back online", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereOfflineBypassesTheWorker(browserName);
  const title = `Pack the tent ${randomBytes(4).toString("hex")}`;
  const reader = await readerHolding(title);
  await signInWithTheWorker(page, reader.credentials);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: /^Inbox/ })
    .click();
  const notifications = page.getByRole("list", { name: "Notifications" });
  await expect(notifications.getByRole("link", { name: title })).toBeVisible();

  await context.setOffline(true);
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(notifications.getByRole("link", { name: title })).toBeVisible();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  await expect(offlineBanner(page)).toBeVisible();

  await context.setOffline(false);
  await expect(offlineBanner(page)).toBeHidden();
});

test("offline, My tasks > Assigned opens from its saved list, and the tabs that are not saved say so instead of showing an empty list", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereOfflineBypassesTheWorker(browserName);
  const title = `Stake the tomatoes ${randomBytes(4).toString("hex")}`;
  const reader = await readerHolding(title);
  await signInWithTheWorker(page, reader.credentials);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  const tabs = page.getByRole("navigation", { name: "My tasks" });
  await tabs.getByRole("link", { name: "Activity" }).click();
  await expect(page.getByText("No activity of yours yet")).toBeVisible();

  await context.setOffline(true);
  await page.goto("/my-tasks/assigned");
  await expect(offlineBanner(page)).toBeVisible();
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  for (const label of ["Created", "Subscribed", "Activity"]) {
    await tabs.getByRole("link", { name: label }).click();
    await expect(tabs.getByRole("link", { name: label })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.getByText("Not available offline")).toBeVisible();
    await expect(page.getByRole("link", { name: title })).toHaveCount(0);
    await tabs.getByRole("link", { name: "Assigned" }).click();
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    await expect(page.getByText("Not available offline")).toHaveCount(0);
  }
});

test("a recently opened task page opens offline with its comments", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereOfflineBypassesTheWorker(browserName);
  const title = `Fold the map ${randomBytes(4).toString("hex")}`;
  const task = await newTask(title);
  await (await signedInApi(admin)).request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "The map is in the car." },
  });
  await signInWithTheWorker(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(page.getByText("The map is in the car.")).toBeVisible();

  await context.setOffline(true);
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(page.getByText("The map is in the car.")).toBeVisible();
});

test("a comment written offline fails with the offline message, and nothing is sent once back online", async ({
  page,
  context,
}) => {
  const title = `Check the tyres ${randomBytes(4).toString("hex")}`;
  const task = await newTask(title);
  await signInWithTheWorker(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();

  await context.setOffline(true);
  await expect(offlineBanner(page)).toBeVisible();
  await page.getByLabel("Comment", { exact: true }).click();
  await page.keyboard.type("Written without a network");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByRole("alert")).toHaveText(offlineMessage);

  await context.setOffline(false);
  await expect(offlineBanner(page)).toBeHidden();
  await page.reload();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(page.getByText("Written without a network")).toHaveCount(0);
  const { data: timeline } = await (await signedInApi(admin)).request(
    getTaskTimelineRoute,
    { params: { ref: task.identifier } },
  );
  expect(timeline.filter((item) => item.kind === "comment")).toEqual([]);
});

async function signOutLeavingNothingOfThePersonSaved(page: Page) {
  const title = `Water the plants ${randomBytes(4).toString("hex")}`;
  const reader = await readerHolding(title);
  await signInWithTheWorker(page, reader.credentials);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toContain("/api/v1/tasks");

  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toEqual(["/api/v1/instance"]);
  return title;
}

test("signing out clears the person's saved data", async ({ page }) => {
  await signOutLeavingNothingOfThePersonSaved(page);
});

test("after signing out, the next visit offline shows none of the person's tasks", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereOfflineBypassesTheWorker(browserName);
  const title = await signOutLeavingNothingOfThePersonSaved(page);

  await context.setOffline(true);
  await page.goto("/");
  await expect(offlineBanner(page)).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Something went wrong" }),
  ).toBeVisible();
  await expect(page.getByText(title)).toHaveCount(0);
});

async function replaceTheFirstPersonsSession(page: Page) {
  const suffix = randomBytes(4).toString("hex");
  const firstTitle = `Book the ferry ${suffix}`;
  const secondTitle = `Rent the bikes ${suffix}`;
  const first = await readerHolding(firstTitle);
  const second = await readerHolding(secondTitle);
  await signInWithTheWorker(page, first.credentials);
  await page.getByRole("link", { name: firstTitle }).click();
  await expect(page.getByRole("heading", { name: firstTitle })).toBeVisible();
  const firstTaskPath = new URL(page.url()).pathname;
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toContain(`/api/v1${firstTaskPath}`);

  await page.evaluate(
    `fetch(${JSON.stringify(loginRoute.path)}, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: ${JSON.stringify(JSON.stringify(second.credentials))},
    })`,
  );
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .not.toContain(`/api/v1${firstTaskPath}`);
  await page.goto("/");
  await expect(page.getByRole("link", { name: secondTitle })).toBeVisible();
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toEqual(expect.arrayContaining(["/api/v1/me", "/api/v1/tasks"]));
  return { firstTitle, firstTaskPath, secondTitle };
}

test("when a second person's session replaces the first person's, the first person's saved data is cleared before the second person's is saved", async ({
  page,
}) => {
  await replaceTheFirstPersonsSession(page);
});

test("after a second person's session replaced the first person's, the first person's task does not open offline", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereOfflineBypassesTheWorker(browserName);
  const { firstTitle, firstTaskPath, secondTitle } =
    await replaceTheFirstPersonsSession(page);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole("link", { name: secondTitle })).toBeVisible();
  await page.goto(firstTaskPath);
  await expect(
    page.getByRole("heading", { name: "Something went wrong" }),
  ).toBeVisible();
  await expect(page.getByText(firstTitle)).toHaveCount(0);
});

test("the worker keeps saving after a sign-in while the browser's push subscription lookup never answers", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "Making the worker's own push subscription lookup hang needs worker.evaluate, and Playwright exposes service workers only on Chromium",
  );
  const title = `Oil the chain ${randomBytes(4).toString("hex")}`;
  const reader = await readerHolding(title);
  await page.goto("/sign-in");
  await untilControlled(page);
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  await worker.evaluate(
    "PushManager.prototype.getSubscription = () => new Promise(() => {})",
  );

  await signIn(page, reader.credentials);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toEqual(expect.arrayContaining(["/api/v1/me", "/api/v1/tasks"]));
});

test("the worker keeps the 50 most recently opened tasks, so reopening the first task keeps it and the 51st drops every saved answer of the task opened longest ago", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const project = await api.request(createProjectRoute, {
    body: {
      key: `TRIP${randomBytes(3).toString("hex").toUpperCase()}`,
      name: "Road trip",
    },
  });
  const refs: string[] = [];
  for (let stop = 1; stop <= 51; stop++) {
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title: `Stop ${stop}` },
    });
    refs.push(task.identifier);
  }
  const [first = "", second = "", ...rest] = refs;
  const middle = rest.slice(0, -1);
  const last = rest.at(-1) ?? "";
  const opened = [
    `/api/v1/tasks/${first}?include=relay,graph`,
    `/api/v1/tasks/${first}/timeline`,
    `/api/v1/tasks/${first}/subscribers?limit=200`,
    `/api/v1/tasks/${second}`,
    `/api/v1/tasks/${second}/timeline`,
    ...middle.map((ref) => `/api/v1/tasks/${ref}`),
    `/api/v1/tasks/${first}`,
    `/api/v1/tasks/${last}`,
  ];
  await signInWithTheWorker(page, admin);
  await page.evaluate(`(async () => {
    for (const path of ${JSON.stringify(opened)}) await fetch(path);
  })()`);

  const savedTaskPaths = async () =>
    (await savedOutsideTheAppShell(page))
      .filter((path) => path.startsWith("/api/v1/tasks/"))
      .sort();
  await expect
    .poll(savedTaskPaths)
    .toEqual(
      [
        `/api/v1/tasks/${first}`,
        `/api/v1/tasks/${first}`,
        `/api/v1/tasks/${first}/timeline`,
        `/api/v1/tasks/${first}/subscribers`,
        ...[...middle, last].map((ref) => `/api/v1/tasks/${ref}`),
      ].sort(),
    );
});
