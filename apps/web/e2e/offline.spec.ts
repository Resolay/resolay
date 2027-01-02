import {
  createCommentRoute,
  createFavoriteRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listNotificationsRoute,
  listStatusesRoute,
  listTasksRoute,
  listViewPreferencesRoute,
  type Project,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  updateOutcomeRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { offlineRuleFor } from "../src/offline.ts";
import { withDatabase } from "./acceptance/world.ts";
import {
  returnToWindow,
  signedInApi,
  stopFollowingChanges,
  watchReads,
} from "./api.ts";
import { details, readAcmeWebFromGitHub } from "./github-details.ts";
import { admin, serverUrl, uniqueSuffix } from "./instance.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import {
  clickAfterSessionEnds,
  installApiSession,
  openSignedIn,
  signIn,
} from "./sign-in.ts";
import {
  type BrowserContext,
  expect,
  type Page,
  type Route,
  test,
} from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const offlineMessage = "You're offline. Showing saved data.";
function skipWhereTheWorkerCannotGoOffline(browserName: string) {
  test.skip(
    browserName === "firefox",
    "Playwright's Firefox cannot take the service worker offline. While the context has a route, as every test context does, context.setOffline(true) fails the page's requests before the worker sees them. Without a route it only turns navigator.onLine to false, and requests still reach the server",
  );
}

function untilControlled(page: Page) {
  return expect
    .poll(() => page.evaluate("navigator.serviceWorker.controller !== null"))
    .toBe(true);
}

async function signInWithTheWorker(page: Page, api: Reader["api"]) {
  await page.goto("/sign-in");
  await untilControlled(page);
  await openSignedIn(page, api);
}

function offlineBanner(page: Page) {
  return page.getByRole("status").filter({ hasText: offlineMessage });
}

function notRespondingBanner(page: Page) {
  return page
    .getByRole("status")
    .filter({ hasText: "Resolay isn't responding. Showing saved data." });
}

const everyApiRequest = "**/api/**";
const serviceUnavailable = { title: "Service unavailable", status: 503 };

async function answerServiceUnavailable(route: Route) {
  await route.fulfill({
    status: 503,
    headers: { "resolay-saved-answer": "network" },
    json: serviceUnavailable,
  });
}

async function failReads(route: Route) {
  if (route.request().method() === "GET") await answerServiceUnavailable(route);
  else await route.fallback();
}

function nextRead(page: Page, path: string) {
  return page.waitForEvent(
    "requestfinished",
    (request) =>
      request.method() === "GET" && new URL(request.url()).pathname === path,
  );
}

function answerTo(
  page: Page,
  path: string,
  person?: string,
): Promise<{ status: number; savedAnswer: string | null; body: unknown }> {
  const headers = person ? { "Resolay-Expected-User": person } : {};
  return page.evaluate(`(async () => {
    const response = await fetch(${JSON.stringify(path)}, { headers: ${JSON.stringify(headers)} });
    return {
      status: response.status,
      savedAnswer: response.headers.get("resolay-saved-answer"),
      body: await response.json(),
    };
  })()`);
}

function pathAndQuery(url: string): string {
  const { pathname, search } = new URL(url);
  return `${pathname}${search}`;
}

function savedApiAnswers(page: Page): Promise<string[]> {
  return page.evaluate<string[]>(`(async () => {
    const saved = await (await caches.open("resolay-api-2")).keys();
    return saved
      .map(({ url }) => new URL(url))
      .map(({ pathname, search }) => pathname + search)
      .sort();
  })()`);
}

type SavedAnswer = { key: string; status: number; body: string };

function savedApiAnswersInFull(page: Page): Promise<SavedAnswer[]> {
  return page.evaluate<SavedAnswer[]>(`(async () => {
    const cache = await caches.open("resolay-api-2");
    const saved = await Promise.all(
      (await cache.keys()).map(async (request) => {
        const { pathname, search } = new URL(request.url);
        const answer = await cache.match(request);
        if (!answer) return;
        return {
          key: pathname + search,
          status: answer.status,
          body: await answer.text(),
        };
      }),
    );
    return saved.filter(Boolean).sort((one, other) => one.key.localeCompare(other.key));
  })()`);
}

const unreadBadgeAnswer = "/api/v1/notifications?unreadOnly=true&limit=100";
const everythingSaved = { answeredButNotSaved: [], neverSaved: [] };

async function untilTheWorkerHasSaved(
  page: Page,
  unsaved: ReturnType<typeof savingOf>,
  answersTheTestReliesOn: string[],
) {
  await expect
    .poll(() => unsaved(answersTheTestReliesOn))
    .toEqual(everythingSaved);
  const lastInTheWriteQueue = "/api/v1/projects?limit=1";
  await page.evaluate(`(async () => {
    const { id } = await (await caches.match("/api/v1/me")).json();
    await fetch(${JSON.stringify(lastInTheWriteQueue)}, { headers: { "Resolay-Expected-User": id } });
  })()`);
  await expect.poll(() => savedApiAnswers(page)).toContain(lastInTheWriteQueue);
  await expect
    .poll(() => unsaved(answersTheTestReliesOn))
    .toEqual(everythingSaved);
}

function savingOf(page: Page) {
  const answered = new Set<string>();
  page.on("response", (response) => {
    const request = response.request();
    const savable = offlineRuleFor({
      method: request.method(),
      url: response.url(),
      headers: new Headers(request.headers()),
    });
    if (response.ok() && savable !== null && savable.kind !== "team") {
      answered.add(pathAndQuery(response.url()));
    }
  });
  return async (answersTheTestReliesOn: string[]) => {
    const saved = await savedApiAnswers(page);
    const savedPaths = new Set(saved.map((key) => key.split("?")[0]));
    return {
      answeredButNotSaved: [...answered].filter((key) => !saved.includes(key)),
      neverSaved: answersTheTestReliesOn.filter((pathOrKey) =>
        pathOrKey.includes("?")
          ? !saved.includes(pathOrKey)
          : !savedPaths.has(pathOrKey),
      ),
    };
  };
}

type HeldAnswer =
  | "failed"
  | { status: number; savedAnswer: string | null; body: unknown };

const heldRequestHeader = "x-held-by-the-test";

async function holdTheMarkedRequest(
  context: BrowserContext,
  path: string,
  finish: (route: Route) => Promise<void>,
) {
  let reachedTheNetwork = false;
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await context.route(
    (url) => url.pathname === path,
    async (route) => {
      if (route.request().headers()[heldRequestHeader] === undefined) {
        await route.fallback();
        return;
      }
      reachedTheNetwork = true;
      await released;
      await finish(route);
    },
  );
  return { reachedTheNetwork: () => reachedTheNetwork, release };
}

function savedOutsideTheAppShell(page: Page): Promise<string[]> {
  return page.evaluate<string[]>(`(async () => {
    const paths = [];
    for (const name of await caches.keys()) {
      for (const request of await (await caches.open(name)).keys()) {
        const path = new URL(request.url).pathname;
        if (path !== "/appearance.js" || !name.startsWith("resolay-precache-"))
          paths.push(path);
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
  skipWhereTheWorkerCannotGoOffline(browserName);
  const title = `Pack the tent ${uniqueSuffix(8)}`;
  const reader = await readerHolding(title);
  await signInWithTheWorker(page, reader.api);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: /^Inbox/ })
    .click();
  const notifications = page.getByRole("list", { name: "Notifications" });
  await expect(notifications.getByRole("link", { name: title })).toBeVisible();

  await setWorkerOffline(context, true);
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(notifications.getByRole("link", { name: title })).toBeVisible();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  await expect(offlineBanner(page)).toBeVisible();

  await setWorkerOffline(context, false);
  await expect(offlineBanner(page)).toBeHidden();
});

test("the command menu looks up a task number without saving or using a saved answer", async ({
  browserName,
  context,
  page,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Label the storage boxes" },
  });
  const path = `/api/v1/tasks/${task.identifier}`;
  await signInWithTheWorker(page, reader.api);
  const menu = page.getByRole("dialog", { name: "Command menu" });
  const option = menu.getByRole("option", {
    name: `${task.identifier} ${task.title}`,
  });
  const search = async () => {
    await page.keyboard.press("Control+k");
    await menu.getByRole("combobox").pressSequentially(String(task.number));
  };
  await search();
  await expect(option).toBeVisible();
  await page.keyboard.press("Escape");
  const saving = savingOf(page);
  await untilTheWorkerHasSaved(page, saving, ["/api/v1/me"]);
  expect(await savedApiAnswers(page)).not.toContain(path);

  expect(await answerTo(page, path, reader.user.id)).toMatchObject({
    status: 200,
  });
  await untilTheWorkerHasSaved(page, saving, [path]);
  await setWorkerOffline(context, true);
  await search();
  await expect(menu.getByText(/Couldn't search tasks/)).toBeVisible();
  await expect(option).toHaveCount(0);
});

test("the app opens offline with a team list that an earlier version saved without a visibility", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const title = `Fold the map ${uniqueSuffix(8)}`;
  const reader = await readerHolding(title);
  const unsaved = savingOf(page);
  await signInWithTheWorker(page, reader.api);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  await untilTheWorkerHasSaved(page, unsaved, [
    "/api/v1/me",
    "/api/v1/tasks",
    "/api/v1/projects?limit=200",
  ]);
  const savedWithoutVisibility = await page.evaluate<number>(`(async () => {
    const cache = await caches.open("resolay-api-2");
    let teams = 0;
    for (const request of await cache.keys()) {
      if (new URL(request.url).pathname !== "/api/v1/projects") continue;
      const saved = await cache.match(request);
      if (!saved) continue;
      const page = await saved.json();
      for (const team of page.data) delete team.visibility;
      teams += page.data.length;
      await cache.put(
        request,
        new Response(JSON.stringify(page), {
          status: saved.status,
          headers: saved.headers,
        }),
      );
    }
    return teams;
  })()`);
  expect(savedWithoutVisibility).toBeGreaterThan(0);

  await setWorkerOffline(context, true);
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expect(page.getByRole("link", { name: title })).toBeVisible();
});

test("offline, My tasks > Assigned opens from its saved list, and the tabs that are not saved say so instead of showing an empty list", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const title = `Stake the tomatoes ${uniqueSuffix(8)}`;
  const reader = await readerHolding(title);
  await signInWithTheWorker(page, reader.api);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  const tabs = page.getByRole("navigation", { name: "My tasks" });
  await tabs.getByRole("link", { name: "Activity" }).click();
  await expect(page.getByText("No activity of yours yet")).toBeVisible();

  await setWorkerOffline(context, true);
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

test("offline, Assigned ordered by time in status starts with Waiting for you, and a list saved without its fields shows the task and no such group", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const { api, project } = await workspace();
  const title = `Water the seedlings ${uniqueSuffix(8)}`;
  const reader = await readerHolding(title);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const todo = statuses.find(({ type }) => type === "unstarted");
  const { data: held } = await reader.api.request(listTasksRoute, {
    query: { assignee: "me" },
  });
  if (!todo || !held[0]) throw new Error("The task or its status is missing");
  await api.request(updateTaskRoute, {
    params: { ref: held[0].identifier },
    body: { statusId: todo.id },
  });
  await reader.api.request(createViewPreferencesRoute, {
    body: {
      type: "user",
      viewType: "myTasks",
      preferences: { orderByTimeInStatus: true },
    },
  });
  const unsaved = savingOf(page);
  await signInWithTheWorker(page, reader.api);
  const group = page.getByRole("region", { name: "Waiting for you" });
  await expect(group.getByRole("link", { name: title })).toBeVisible();
  await untilTheWorkerHasSaved(page, unsaved, ["/api/v1/me", "/api/v1/tasks"]);

  await setWorkerOffline(context, true);
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(group.getByRole("link", { name: title })).toBeVisible();

  await page.evaluate(`(async () => {
    const cache = await caches.open("resolay-api-2");
    for (const request of await cache.keys()) {
      if (new URL(request.url).pathname !== "/api/v1/tasks") continue;
      const saved = await cache.match(request);
      if (!saved) continue;
      const page = await saved.json();
      for (const task of page.data) {
        delete task.isWaiting;
        delete task.holderSince;
        delete task.statusSince;
      }
      await cache.put(
        request,
        new Response(JSON.stringify(page), {
          status: saved.status,
          headers: saved.headers,
        }),
      );
    }
  })()`);
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  await expect(group).toHaveCount(0);
});

test("a recently opened task page opens offline with its comments", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const title = `Fold the map ${uniqueSuffix(8)}`;
  const task = await newTask(title);
  const api = await signedInApi(admin);
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "The map is in the car." },
  });
  await signInWithTheWorker(page, api);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(page.getByText("The map is in the car.")).toBeVisible();
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toContain(`/api/v1/tasks/${task.identifier}/timeline`);

  await setWorkerOffline(context, true);
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(page.getByText("The map is in the car.")).toBeVisible();
});

test("a comment written offline waits through a reload and is sent once back online", async ({
  page,
  context,
  browserName,
}) => {
  const title = `Check the tyres ${uniqueSuffix(8)}`;
  const task = await newTask(title);
  let commentCanSend = false;
  await page.exposeFunction("commentCanSend", () => commentCanSend);
  await page.addInitScript((path) => {
    const send = window.fetch;
    const browser: Window & { commentCanSend?(): Promise<boolean> } = window;
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      const createsComment =
        request.method === "POST" && new URL(request.url).pathname === path;
      if (createsComment && !(await browser.commentCanSend?.()))
        throw new TypeError("Failed to fetch");
      return send(request);
    };
  }, `/api/v1/tasks/${task.identifier}/comments`);
  const api = await signedInApi(admin);
  await signInWithTheWorker(page, api);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();

  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toContain(`/api/v1/tasks/${task.identifier}`);
  await expect(page.getByLabel("Comment", { exact: true })).toBeEditable();
  if (browserName === "firefox") await context.unrouteAll();
  await setWorkerOffline(context, true);
  await expect(offlineBanner(page)).toBeVisible();
  await page.getByLabel("Comment", { exact: true }).click();
  await page.keyboard.type("Written without a network");
  await page.keyboard.press("ControlOrMeta+Enter");
  const waiting = page.getByRole("region", { name: "Unsent comment" });
  await expect(waiting).toContainText("Written without a network");
  await expect(offlineBanner(page)).toContainText(
    "1 change is waiting for the connection.",
  );
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(waiting).toContainText("Written without a network");
  const comments = async () => {
    const { data } = await api.request(getTaskTimelineRoute, {
      params: { ref: task.identifier },
    });
    return data.filter((item) => item.kind === "comment");
  };
  expect(await comments()).toHaveLength(0);

  commentCanSend = true;
  await setWorkerOffline(context, false);
  await page.waitForFunction(() => navigator.onLine);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(waiting).toHaveCount(0);
  await expect(offlineBanner(page)).toBeHidden();
  await expect(page.getByRole("region", { name: "Activity" })).toContainText(
    "Written without a network",
  );
  expect(await comments()).toHaveLength(1);
});

test("offline, a favorite opens its task from the saved list, and signing out removes the list", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const title = `Mend the kite ${uniqueSuffix(8)}`;
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const task = await newTask(title);
  await reader.api.request(createFavoriteRoute, {
    body: { type: "task", id: task.id },
  });
  const favorites = page.getByRole("list", { name: "Favorites" });
  await signInWithTheWorker(page, reader.api);
  const favorite = favorites.getByRole("link", { name: title });
  const heading = page.getByRole("heading", { name: title });
  await favorite.click();
  await expect(heading).toBeVisible();
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toContain(`/api/v1/tasks/${task.identifier}`);
  await page.goto("/my-tasks/assigned");
  await expect(favorite).not.toHaveAttribute("aria-current");
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toEqual(expect.arrayContaining(["/api/v1/favorites", "/api/v1/projects"]));

  await setWorkerOffline(context, true);
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await favorite.click();
  await expect(heading).toBeVisible();
  await expect(favorite).toHaveAttribute("aria-current", "page");

  await setWorkerOffline(context, false);
  await expect(offlineBanner(page)).toBeHidden();
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toEqual(["/api/v1/instance"]);
});

async function signOutLeavingNothingOfThePersonSaved(page: Page) {
  const title = `Water the plants ${uniqueSuffix(8)}`;
  const reader = await readerHolding(title);
  await signInWithTheWorker(page, reader.api);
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

test("a page whose list is refused because the session ended clears the person's saved data", async ({
  page,
}) => {
  const reader = await readerHolding("Sweep the porch");
  await page.clock.setFixedTime(Date.now());
  await stopFollowingChanges(page);
  await signInWithTheWorker(page, reader.api);
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toEqual(expect.arrayContaining(["/api/v1/me", "/api/v1/labels"]));

  await clickAfterSessionEnds(
    page.getByRole("link", { name: "Projects", exact: true }),
  );
  await expect(
    page.getByRole("dialog", { name: "Sign in again" }),
  ).toBeVisible();
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toEqual(["/api/v1/instance"]);
});

test("signing out clears the person's saved data", async ({ page }) => {
  await signOutLeavingNothingOfThePersonSaved(page);
});

const hullTasks = ["Caulk", "Sand", "Prime", "Paint", "Launch"];

async function hullTeam(
  visibility: "private" | "public" = "private",
  titles = hullTasks,
) {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `HULL${suffix}`, name: `Hull ${suffix}`, visibility },
  });
  for (const title of titles)
    await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `${title} the hull ${suffix}`,
        priority: title === "Paint" ? 1 : 0,
      },
    });
  return project;
}

async function readerOf(projects: Project[]) {
  const { api, project } = await workspace();
  const reader = await newReader(api, projects[0] ?? project);
  for (const { key } of projects.slice(1))
    await api.request(setProjectMemberRoute, {
      params: { key, actorId: reader.user.id },
      body: { role: "member" },
    });
  return { api, reader };
}

const hullRows = (page: Page, { key }: Project) =>
  page
    .getByRole("main")
    .getByRole("link", { name: `the hull ${key.replace("HULL", "")}` });

async function storedLists(page: Page) {
  const saved = await savedApiAnswersInFull(page);
  const lists = saved.filter(({ key }) => key.includes("/tasks?project="));
  return lists.map(({ key, body }) => [
    key.match(/project=(\w+)/)?.[1],
    JSON.parse(body).data.length,
  ]);
}

async function openTheHull(page: Page, project: Project, tasks: number) {
  await page.goto(`/teams/${project.key}`);
  await expect(hullRows(page, project)).toHaveCount(tasks);
  await expect
    .poll(() => storedLists(page))
    .toContainEqual([project.key, tasks]);
}

const notAvailable = (page: Page) => page.getByText("Not available offline");

test("a team list that the server gives in three pages opens whole in a new tab offline, where its filters work, and pages that are not stored say so", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const project = await hullTeam();
  await withDatabase((database) =>
    database.query(
      "UPDATE task SET updated_at = now() - interval '70 days' WHERE project_id = $1",
      [project.id],
    ),
  );
  const { reader } = await readerOf([project]);
  await signInWithTheWorker(page, reader.api);
  const pagesAskedFor: (string | null)[] = [];
  page.on("request", (request) => {
    const { pathname, searchParams } = new URL(request.url());
    if (
      pathname === "/api/v1/tasks" &&
      searchParams.get("project") === project.key
    )
      pagesAskedFor.push(searchParams.get("cursor"));
  });
  await page.addInitScript((key) => {
    const send = window.fetch;
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (
        url.pathname === "/api/v1/events" &&
        url.searchParams.has("changesOnly")
      )
        return new Response(null, { status: 429 });
      if (
        url.pathname !== "/api/v1/tasks" ||
        url.searchParams.get("project") !== key
      )
        return send(request);
      url.searchParams.set("limit", "2");
      return send(url, request);
    };
  }, project.key);
  await openTheHull(page, project, hullTasks.length);
  expect(pagesAskedFor).toEqual([null, expect.any(String), expect.any(String)]);

  await setWorkerOffline(context, true);
  const tab = await context.newPage();
  await tab.goto(`/teams/${project.key}`);
  await expect(offlineBanner(tab)).toBeVisible();
  await expect(hullRows(tab, project)).toHaveCount(hullTasks.length);
  await tab.getByRole("button", { name: "Filter", exact: true }).click();
  await tab.getByRole("menuitem", { name: "Priority" }).hover();
  await tab.getByRole("menuitemcheckbox", { name: "Urgent" }).click();
  await tab.keyboard.press("Escape");
  await tab.keyboard.press("Escape");
  await expect(hullRows(tab, project)).toHaveText([/^Paint/]);

  await tab.goto(`/teams/${project.key}?priority=1&updated=older60`);
  await expect(offlineBanner(tab)).toBeVisible();
  await expect(hullRows(tab, project)).toHaveText([/^Paint/]);
  await tab.goto(`/teams/${project.key}?priority=1&updated=last7`);
  await expect(
    tab.getByText("No tasks match these filters", { exact: true }),
  ).toBeVisible();

  for (const path of ["backlog", "views"]) {
    await tab.goto(`/teams/${project.key}/${path}`);
    await expect(notAvailable(tab)).toBeVisible();
    await expect(tab.getByText("Failed to fetch")).toHaveCount(0);
  }
  await setWorkerOffline(context, false);
  await tab.getByRole("button", { name: "Try again" }).click();
  await expect(tab.getByText("No views yet.")).toBeVisible();
});

test("a link that the pointer only touched neither stores a sixth team nor takes away one of the five", async ({
  page,
}) => {
  const teams = await Promise.all(
    Array.from({ length: 6 }, () => hullTeam("private", ["Sand"])),
  );
  const { reader } = await readerOf(teams);
  await signInWithTheWorker(page, reader.api);
  const five = teams.slice(0, 5);
  for (const team of five) await openTheHull(page, team, 1);
  const sixth = teams[5]?.key;

  const read = page.waitForResponse(
    (response) =>
      response.url().includes("/api/v1/tasks?") &&
      response.url().includes(`project=${sixth}`),
  );
  await page.locator(`a[href="/teams/${sixth}"]`).first().hover();
  await (await read).finished();
  await page.getByRole("link", { name: "Inbox" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();

  expect((await storedLists(page)).toSorted()).toEqual(
    five.map(({ key }) => [key, 1]).toSorted(),
  );
});

test("a list that was first read for the suggestions of an editor is stored when the person opens the team", async ({
  page,
}) => {
  const project = await hullTeam("private", ["Sand"]);
  const { reader, api } = await readerOf([project]);
  const { data } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const done = data.find((s) => s.type === "completed");
  if (!done) throw new Error("Missing completed status");
  await api.request(updateTaskRoute, {
    params: { ref: `${project.key}-1` },
    body: { statusId: done.id },
  });
  await signInWithTheWorker(page, reader.api);
  await stopFollowingChanges(page);
  const taskList = (url: string) =>
    url.includes(`tasks?project=${project.key}`);
  const listRead = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" && taskList(response.url()),
  );
  let lists = 0;
  page.on("request", (request) => {
    if (taskList(request.url())) lists += 1;
  });
  await page.goto(`/tasks/${project.key}-1`);
  const comment = page.getByRole("textbox", { name: "Comment", exact: true });
  await comment.click();
  expect(lists).toBe(0);
  const release = await page.evaluateHandle((key) => {
    const held = Promise.withResolvers<void>();
    const send = window.fetch;
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      const response = await send(request);
      if (request.url.includes(`tasks?project=${key}`)) await held.promise;
      return response;
    };
    return held.resolve;
  }, project.key);
  await page.keyboard.type("@");
  await listRead;
  await page.keyboard.type(`${project.key}-1`);
  await release.evaluate((resume) => resume());
  await expect(
    page.getByRole("option", { name: /Sand the hull/ }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  expect(lists).toBe(1);
  expect(await storedLists(page)).toEqual([]);

  await page.locator(`a[href="/teams/${project.key}"]`).first().click();

  await expect(hullRows(page, project)).toHaveCount(1);
  await expect.poll(() => storedLists(page)).toEqual([[project.key, 1]]);
  expect(lists).toBe(1);
});

async function holdsATaskOf({ key }: Project, { user, api: own }: Reader) {
  const { api } = await workspace();
  const { task } = await api.request(updateTaskRoute, {
    params: { ref: `${key}-1` },
    body: { assigneeId: user.id },
  });
  const query = { limit: 200 };
  await expect
    .poll(
      async () =>
        (await own.requestAll(listNotificationsRoute, { query })).map(
          ({ task }) => task.identifier,
        ),
      { timeout: 15_000 },
    )
    .toContain(`${key}-1`);
  return task;
}

async function leave(page: Page, { name }: Project) {
  await page
    .getByRole("button", { name: `${name} actions`, exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Leave team…" }).click();
  await page.getByRole("button", { name: "Leave team" }).click();
}

test("leaving a public team takes its stored list away at once, and My tasks opens offline after its next visit", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const left = await hullTeam("public");
  const kept = await hullTeam();
  const { reader } = await readerOf([left, kept]);
  await signInWithTheWorker(page, reader.api);
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await openTheHull(page, kept, hullTasks.length);
  await openTheHull(page, left, hullTasks.length);

  await leave(page, left);
  await expect(page.getByRole("button", { name: "Join" })).toBeVisible();

  await expect
    .poll(() => storedLists(page))
    .toEqual([[kept.key, hullTasks.length]]);
  const unsaved = savingOf(page);
  await page.goto("/my-tasks/assigned");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await untilTheWorkerHasSaved(page, unsaved, ["/api/v1/tasks"]);
  await setWorkerOffline(context, true);
  await page.goto(`/teams/${kept.key}`);
  await expect(hullRows(page, kept)).toHaveCount(hullTasks.length);
  await page.goto("/my-tasks/assigned");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(notAvailable(page)).toHaveCount(0);
});

test("when the connection is lost right after the person left a private team, nothing of it opens", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const left = await hullTeam();
  const kept = await hullTeam();
  const { reader } = await readerOf([left, kept]);
  const { id } = await holdsATaskOf(left, reader);
  await reader.api.request(createFavoriteRoute, { body: { type: "task", id } });
  await signInWithTheWorker(page, reader.api);
  const personalPages = ["/my-tasks/assigned", "/inbox"];
  for (const path of personalPages) {
    await page.goto(path);
    await expect(hullRows(page, left).first()).toBeVisible();
  }
  await expect
    .poll(async () =>
      (await savedApiAnswersInFull(page))
        .filter(({ body }) => body.includes(`${left.key}-1`))
        .map(({ key }) => key.split("?")[0]),
    )
    .toEqual(
      expect.arrayContaining([
        "/api/v1/favorites",
        "/api/v1/notifications",
        "/api/v1/tasks",
      ]),
    );
  await openTheHull(page, kept, hullTasks.length);
  await page.goto(`/tasks/${left.key}-1`);
  await openTheHull(page, left, hullTasks.length);
  await page.exposeFunction("disconnect", () =>
    setWorkerOffline(context, true),
  );
  await page.evaluate(() => {
    const send = window.fetch;
    window.fetch = async (input, init) => {
      const response = await send(input, init);
      if (response.ok && /\/members\/[^/]+$/.test(response.url))
        await (
          window as typeof window & { disconnect(): Promise<void> }
        ).disconnect();
      return response;
    };
  });

  await leave(page, left);

  await expect(offlineBanner(page)).toBeVisible();
  await expect
    .poll(async () =>
      (await savedApiAnswersInFull(page))
        .filter(({ key }) => /^\/api\/v1\/(?!me$)/.test(key))
        .filter((saved) => JSON.stringify(saved).includes(left.key)),
    )
    .toEqual([]);
  const teamPages = [`/teams/${left.key}`, `/tasks/${left.key}-1`];
  for (const path of [...teamPages, ...personalPages]) {
    await page.goto(path);
    await expect(offlineBanner(page)).toBeVisible();
    await expect(page.getByText(/the hull/)).toHaveCount(0);
  }
  await page.goto(`/teams/${kept.key}`);
  await expect(hullRows(page, kept)).toHaveCount(hullTasks.length);
});

test("a team that the person lost while offline shows its saved list until the next connection, and then nothing of it stays", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const project = await hullTeam();
  const { api, reader } = await readerOf([project]);
  const reads = watchReads(context, (request) =>
    new URL(request.url()).pathname.startsWith("/api/v1/"),
  );
  await signInWithTheWorker(page, reader.api);
  await openTheHull(page, project, hullTasks.length);

  await setWorkerOffline(context, true);
  await reads.settled();
  await api.request(removeProjectMemberRoute, {
    params: { key: project.key, actorId: reader.user.id },
  });
  await page.reload();
  await expect(hullRows(page, project)).toHaveCount(hullTasks.length);

  await setWorkerOffline(context, false);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect
    .poll(async () => JSON.stringify(await savedApiAnswersInFull(page)))
    .not.toContain(project.key);
  await setWorkerOffline(context, true);
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(hullRows(page, project)).toHaveCount(0);
});

test("after signing out, the next visit offline shows none of the person's tasks", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const title = await signOutLeavingNothingOfThePersonSaved(page);

  await setWorkerOffline(context, true);
  await page.goto("/");
  await expect(offlineBanner(page)).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Something went wrong" }),
  ).toBeVisible();
  await expect(page.getByText(title)).toHaveCount(0);
});

async function replaceTheFirstPersonsSession(page: Page) {
  const suffix = uniqueSuffix(8);
  const firstTitle = `Book the ferry ${suffix}`;
  const secondTitle = `Rent the bikes ${suffix}`;
  const first = await readerHolding(firstTitle);
  const second = await readerHolding(secondTitle);
  await signInWithTheWorker(page, first.api);
  await page.getByRole("link", { name: firstTitle }).click();
  await expect(page.getByRole("heading", { name: firstTitle })).toBeVisible();
  const firstTaskPath = new URL(page.url()).pathname;
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toContain(`/api/v1${firstTaskPath}`);

  await page.goto("/appearance.js");
  await untilControlled(page);
  await installApiSession(page, second.api);
  expect((await answerTo(page, "/api/v1/me")).status).toBe(200);
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .not.toContain(`/api/v1${firstTaskPath}`);
  const secondPage = await page.context().newPage();
  await page.close();
  await secondPage.goto("/");
  const secondTask = secondPage.getByRole("link", { name: secondTitle });
  await expect(secondTask).toBeVisible();
  await expect
    .poll(() => savedOutsideTheAppShell(secondPage))
    .toEqual(expect.arrayContaining(["/api/v1/me", "/api/v1/tasks"]));
  return { firstTitle, firstTaskPath, secondTitle, page: secondPage };
}

test("when a second person's session replaces the first person's, the first person's saved data is cleared before the second person's is saved", async ({
  page,
}) => {
  await replaceTheFirstPersonsSession(page);
});

test("after a second person's session replaced the first person's, the first person's task does not open offline", async ({
  page: firstPage,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const { firstTitle, firstTaskPath, secondTitle, page } =
    await replaceTheFirstPersonsSession(firstPage);

  await setWorkerOffline(context, true);
  await page.reload();
  await expect(page.getByRole("link", { name: secondTitle })).toBeVisible();
  await page.goto(firstTaskPath);
  await expect(
    page.getByText("This task isn't available offline"),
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
  const title = `Oil the chain ${uniqueSuffix(8)}`;
  const reader = await readerHolding(title);
  await page.goto("/sign-in");
  await untilControlled(page);
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  await worker.evaluate(`(() => {
    self.unansweredPushLookups = 0;
    PushManager.prototype.getSubscription = () => {
      self.unansweredPushLookups += 1;
      return new Promise(() => {});
    };
  })()`);

  await signIn(page, reader.credentials);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  await expect
    .poll(() => worker.evaluate("self.unansweredPushLookups"))
    .toBeGreaterThan(0);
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
      key: `TRIP${uniqueSuffix().toUpperCase()}`,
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
    `/api/v1/tasks/${first}?include=relay,graph,pullRequests`,
    `/api/v1/tasks/${first}/timeline`,
    `/api/v1/tasks/${first}/subscribers?limit=200`,
    `/api/v1/tasks/${second}`,
    `/api/v1/tasks/${second}/timeline`,
    ...middle.map((ref) => `/api/v1/tasks/${ref}`),
    `/api/v1/tasks/${first}`,
    `/api/v1/tasks/${last}`,
  ];
  await signInWithTheWorker(page, api);
  await page.evaluate(`(async () => {
    const { id } = await (await fetch("/api/v1/me")).json();
    for (const path of ${JSON.stringify(opened)}) await fetch(path, { headers: { "Resolay-Expected-User": id } });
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

test("the worker removes the saved answer header from a precached answer", async ({
  page,
}) => {
  await page.goto("/sign-in");
  await untilControlled(page);
  expect(
    await page.evaluate(`(async () => {
      const [name] = (await caches.keys()).filter((name) => name !== "resolay-api-2");
      const precache = await caches.open(name);
      const storedOnlyInThePrecache = "<!-- stored by the test -->";
      const shell =
        (await (await precache.match("/index.html")).text()) +
        storedOnlyInThePrecache;
      await precache.put(
        "/index.html",
        new Response(shell, {
          headers: {
            "content-type": "text/html",
            "resolay-saved-answer": "network",
          },
        }),
      );
      const precached = await precache.match("/index.html");
      const returned = await fetch("/index.html");
      return {
        precachedHeader: precached.headers.get("resolay-saved-answer"),
        returnedHeader: returned.headers.get("resolay-saved-answer"),
        returnedFromThePrecache: (await returned.text()).endsWith(
          storedOnlyInThePrecache,
        ),
      };
    })()`),
  ).toEqual({
    precachedHeader: "network",
    returnedHeader: null,
    returnedFromThePrecache: true,
  });
});

test("the worker deletes the saved answers of an earlier version when it takes over", async ({
  page,
}) => {
  await page.goto("/favicon.svg");
  await page.evaluate(`caches.open("resolay-api").then(() => null)`);

  await page.goto("/sign-in");
  await untilControlled(page);

  expect(await page.evaluate("caches.keys()")).not.toContain("resolay-api");
});

test("the worker replaces the appearance script of an earlier version when it takes over", async ({
  page,
}) => {
  await page.goto("/favicon.svg");
  await page.evaluate(`caches.open("resolay-precache-earlier").then((cache) =>
    cache.put("/appearance.js", new Response("earlier")))`);

  await page.goto("/sign-in");
  await untilControlled(page);

  const served = await page.request.get("/appearance.js");
  expect(
    await page.evaluate(`(async () => {
      const copies = [];
      for (const name of await caches.keys()) {
        const copy = await (await caches.open(name)).match("/appearance.js");
        if (copy !== undefined) copies.push(await copy.text());
      }
      return copies;
    })()`),
  ).toEqual([await served.text()]);
});

test("a pull request that the app reads shows its address and typed title only while offline, and no saved answer holds its title or state", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "This browser cannot route service worker requests.",
  );
  const title = `Print the map ${uniqueSuffix(8)}`;
  const reader = await readerHolding(title);
  const [task] = await reader.api.requestAll(listTasksRoute, {
    query: { holder: "me" },
  });
  await reader.api.request(updateTaskRoute, {
    params: { ref: task?.identifier ?? "" },
    body: {
      pullRequests: [
        { url: "https://github.com/acme/web/pull/128", title: "Typed" },
      ],
    },
  });
  const stopReading = await readAcmeWebFromGitHub(context);
  const unsaved = savingOf(page);
  await signInWithTheWorker(page, reader.api);
  const row = page.getByRole("link", { name: title });
  await expect(row).toHaveAccessibleDescription(/1 pull request, open/);
  await row.click();
  const link = page
    .getByRole("region", { name: "Pull requests" })
    .getByRole("link");
  await expect(link).toContainText(details.title);
  await untilTheWorkerHasSaved(page, unsaved, [
    "/api/v1/tasks",
    `/api/v1/tasks/${task?.identifier}`,
  ]);
  const saved = (await savedApiAnswersInFull(page))
    .map(({ body }) => body)
    .filter((body) => body.includes("pullRequestState"));
  expect(saved.length).toBeGreaterThan(1);
  for (const body of saved) {
    expect(body).not.toContain(details.title);
    expect(body).not.toMatch(/"pullRequestState":"/);
  }

  await stopReading();
  await setWorkerOffline(context, true);
  await page.reload();
  await expect(offlineBanner(page)).toBeVisible();
  await expect(link).toHaveAccessibleName("acme/web#128 Typed");
  await page.goto("/");
  await expect(row).toHaveAccessibleDescription(/1 pull request(?!,)/);
});

test.describe("when the worker's own requests fail", () => {
  test.skip(
    ({ browserName }) => browserName !== "chromium",
    "This browser cannot route service worker requests.",
  );

  test("when the server answers 5xx after one online visit, My tasks and the Inbox show their saved lists under the not-responding banner, which goes away when the server answers again", async ({
    page,
    context,
  }) => {
    const title = `Pitch the tent ${uniqueSuffix(8)}`;
    const reader = await readerHolding(title);
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, reader.api);
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: /^Inbox/ })
      .click();
    const notifications = page.getByRole("list", { name: "Notifications" });
    await expect(
      notifications.getByRole("link", { name: title }),
    ).toBeVisible();
    await untilTheWorkerHasSaved(page, unsaved, [
      "/api/v1/instance",
      "/api/v1/me",
      "/api/v1/tasks",
      "/api/v1/notifications",
      unreadBadgeAnswer,
    ]);

    await context.route(everyApiRequest, answerServiceUnavailable);
    await page.reload();
    await expect(notRespondingBanner(page)).toBeVisible();
    await expect(
      notifications.getByRole("link", { name: title }),
    ).toBeVisible();
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    await expect(notRespondingBanner(page)).toBeVisible();
    await expect(offlineBanner(page)).toBeHidden();

    await context.unroute(everyApiRequest, answerServiceUnavailable);
    await page.getByRole("link", { name: title }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(notRespondingBanner(page)).toBeHidden();
  });

  for (const { list, path } of [
    { list: "My tasks", path: async () => "/my-tasks/assigned" },
    {
      list: "a team's task list",
      path: async () => `/teams/${(await workspace()).project.key}`,
    },
  ]) {
    test(`while reads answer 5xx, a row of ${list} keeps an accepted change, and the next change of the row is accepted`, async ({
      page,
      context,
    }) => {
      const title = `Mend the net ${uniqueSuffix(8)}`;
      const reader = await readerHolding(title);
      const unsaved = savingOf(page);
      await signInWithTheWorker(page, reader.api);
      await page.goto(await path());
      const row = page
        .getByRole("main")
        .getByRole("listitem")
        .filter({ has: page.getByRole("link", { name: title }) });
      await expect(row).toBeVisible();
      const href = await row.getByRole("link").getAttribute("href");
      await untilTheWorkerHasSaved(page, unsaved, [
        "/api/v1/me",
        "/api/v1/tasks",
      ]);
      const changePriority = async (from: string, to: string) => {
        const read = nextRead(page, listTasksRoute.path);
        await row.getByRole("button", { name: `Priority: ${from}` }).click();
        await page
          .getByRole("menu", { name: "Priority" })
          .getByRole("menuitem", { name: to })
          .click();
        await read;
      };

      await context.route(everyApiRequest, failReads);
      await changePriority("No priority", "High");
      await changePriority("High", "Low");
      await expect(
        row.getByRole("button", { name: "Priority: Low" }),
      ).toBeVisible();
      await expect(page.getByRole("alert")).toHaveCount(0);
      expect(
        await reader.api.request(getTaskRoute, {
          params: { ref: (href ?? "").replace("/tasks/", "") },
        }),
      ).toMatchObject({ priority: 4 });
    });
  }

  test("while reads answer 5xx, a saved Display option stays after leaving My tasks, and Reset to default removes it", async ({
    page,
    context,
  }) => {
    const title = `Sort the buoys ${uniqueSuffix(8)}`;
    const reader = await readerHolding(title);
    const options = { viewType: "myTasks" } as const;
    await reader.api.request(createViewPreferencesRoute, {
      body: {
        ...options,
        type: "user",
        preferences: { taskGrouping: "priority" },
      },
    });
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, reader.api);
    const group = (name: string) => page.getByRole("region", { name });
    const leaveAndComeBack = async () => {
      await page
        .getByRole("navigation", { name: "Main" })
        .getByRole("link", { name: /^Inbox/ })
        .click();
      await expect(
        page.getByRole("list", { name: "Notifications" }),
      ).toBeVisible();
      await page.goBack();
      await expect(
        page.getByRole("heading", { name: "My tasks" }),
      ).toBeVisible();
      await expect(page.getByRole("link", { name: title })).toBeVisible();
    };
    await expect(group("No priority")).toBeVisible();
    await leaveAndComeBack();
    await untilTheWorkerHasSaved(page, unsaved, [
      "/api/v1/me",
      "/api/v1/tasks",
      "/api/v1/notifications",
      listViewPreferencesRoute.path,
    ]);

    await context.route(everyApiRequest, failReads);
    const menu = page.getByRole("menu", { name: "Display options" });
    await page.getByRole("button", { name: "Display options" }).click();
    const readAfterTheSave = nextRead(page, listViewPreferencesRoute.path);
    await menu.getByRole("menuitemradio", { name: "No grouping" }).click();
    await readAfterTheSave;
    await page.keyboard.press("Escape");
    await leaveAndComeBack();
    await expect(group("No priority")).toHaveCount(0);

    await page.getByRole("button", { name: "Display options" }).click();
    const readAfterTheReset = nextRead(page, listViewPreferencesRoute.path);
    await menu.getByRole("menuitem", { name: "Reset to default" }).click();
    await readAfterTheReset;
    await page.getByRole("button", { name: "Display options" }).click();
    await expect(
      menu.getByRole("menuitem", { name: "Reset to default" }),
    ).toBeDisabled();
    await expect(
      menu.getByRole("menuitemradio", { name: "Status", exact: true }),
    ).toBeChecked();
    expect(
      await reader.api.request(listViewPreferencesRoute, { query: options }),
    ).toEqual({ data: [] });
  });

  test("when the network drops while navigator.onLine stays true, the offline banner shows and a comment waits, and is sent when the network is back", async ({
    page,
    context,
  }) => {
    const title = `Charge the lantern ${uniqueSuffix(8)}`;
    const reader = await readerHolding(title);
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, reader.api);
    await page.getByRole("link", { name: title }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    const taskAnswer = `/api/v1${new URL(page.url()).pathname}`;
    const mainNavigation = page.getByRole("navigation", { name: "Main" });
    await mainNavigation.getByRole("link", { name: "My tasks" }).click();
    await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    await untilTheWorkerHasSaved(page, unsaved, [
      "/api/v1/instance",
      "/api/v1/me",
      "/api/v1/tasks",
      taskAnswer,
      `${taskAnswer}/timeline`,
      unreadBadgeAnswer,
    ]);

    const creationRequests: string[] = [];
    let networkIsDown = true;
    let theNetworkIsBack = () => {};
    const untilTheNetworkIsBack = new Promise<void>((resolve) => {
      theNetworkIsBack = () => {
        networkIsDown = false;
        resolve();
      };
    });
    const dropTheNetwork = async (route: Route) => {
      if (!networkIsDown) {
        await route.fallback();
        return;
      }
      const request = route.request();
      const savedByTheWorker =
        offlineRuleFor({
          method: request.method(),
          url: request.url(),
          headers: new Headers(request.headers()),
        }) !== null;
      if (request.method() !== "GET") {
        const { pathname } = new URL(request.url());
        if (
          request.method() === "POST" &&
          (pathname === `${taskAnswer}/comments` ||
            pathname === createTaskRoute.path)
        ) {
          creationRequests.push(request.url());
        }
      } else if (!savedByTheWorker) {
        await untilTheNetworkIsBack;
        await route.fallback();
        return;
      }
      await route.abort("internetdisconnected");
    };
    await context.route(everyApiRequest, dropTheNetwork);
    await page.getByRole("link", { name: title }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(offlineBanner(page)).toBeVisible();
    expect(await answerTo(page, "/api/v1/me")).toMatchObject({
      status: 200,
      savedAnswer: "network",
      body: { id: reader.user.id },
    });
    expect(await page.evaluate<boolean>("navigator.onLine")).toBe(true);
    await page.getByLabel("Comment", { exact: true }).click();
    await page.keyboard.type("Written through a dead network");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(
      page.getByRole("region", { name: "Unsent comment" }),
    ).toContainText("Written through a dead network");
    expect(creationRequests).toEqual([]);
    await page.evaluate(
      `fetch(${JSON.stringify(createTaskRoute.path)}, { method: "POST" }).catch(() => {})`,
    );
    expect(creationRequests).toEqual([
      new URL(createTaskRoute.path, serverUrl).href,
    ]);

    theNetworkIsBack();
    await mainNavigation.getByRole("link", { name: /^Inbox/ }).click();
    await expect(
      page
        .getByRole("list", { name: "Notifications" })
        .getByRole("link", { name: title }),
    ).toBeVisible();
    await expect(offlineBanner(page)).toBeHidden();
    await expect
      .poll(async () => {
        const { data } = await reader.api.request(getTaskTimelineRoute, {
          params: { ref: taskAnswer.replace("/api/v1/tasks/", "") },
        });
        return data.filter((item) => item.kind === "comment").length;
      })
      .toBe(1);
  });

  test("a 5xx without a saved answer passes through without the saved answer header, and a 5xx on /me answers the saved person and keeps what is saved", async ({
    page,
    context,
  }) => {
    const title = `Refill the stove ${uniqueSuffix(8)}`;
    const reader = await readerHolding(title);
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, reader.api);
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    await untilTheWorkerHasSaved(page, unsaved, [
      "/api/v1/instance",
      "/api/v1/me",
      "/api/v1/tasks",
      unreadBadgeAnswer,
    ]);
    const savedBefore = await savedApiAnswersInFull(page);
    const savedAreIntact = async () => {
      const savedNow = await savedApiAnswersInFull(page);
      expect(savedNow).toEqual(expect.arrayContaining(savedBefore));
      expect(savedNow.filter(({ status }) => status !== 200)).toEqual([]);
    };

    await context.route(everyApiRequest, answerServiceUnavailable);
    expect(await answerTo(page, "/api/v1/tasks/NEVER-1")).toEqual({
      status: 503,
      savedAnswer: null,
      body: serviceUnavailable,
    });
    expect(await answerTo(page, "/api/v1/me")).toMatchObject({
      status: 200,
      savedAnswer: "server",
      body: { id: reader.user.id },
    });
    await savedAreIntact();
    await page.reload();
    await expect(notRespondingBanner(page)).toBeVisible();
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    expect(await answerTo(page, "/api/v1/me")).toMatchObject({
      savedAnswer: "server",
    });
    await savedAreIntact();

    await context.unroute(everyApiRequest, answerServiceUnavailable);
    expect(await answerTo(page, "/api/v1/me")).toMatchObject({
      status: 200,
      savedAnswer: null,
      body: { id: reader.user.id },
    });
  });

  test("a request that answers 5xx, or fails, after another person signed in passes its own outcome through instead of that person's saved answer", async ({
    page,
    context,
  }) => {
    const suffix = uniqueSuffix(8);
    const first = await readerHolding(`Wax the skis ${suffix}`);
    const second = await readerHolding(`Tune the radio ${suffix}`);
    const mePath = "/api/v1/me";
    const projectsPath = "/api/v1/projects";
    const answerOf = (path: string, headers: Record<string, string>) =>
      `fetch(${JSON.stringify(path)}, { headers: ${JSON.stringify(headers)} }).then(
        async (response) => ({
          status: response.status,
          savedAnswer: response.headers.get("resolay-saved-answer"),
          body: await response.json(),
        }),
        () => "failed",
      )`;
    await signInWithTheWorker(page, first.api);
    await expect(
      page.getByRole("link", { name: `Wax the skis ${suffix}` }),
    ).toBeVisible();

    const me = await holdTheMarkedRequest(
      context,
      mePath,
      answerServiceUnavailable,
    );
    const projects = await holdTheMarkedRequest(
      context,
      projectsPath,
      (route) => route.abort("internetdisconnected"),
    );
    const held = { [heldRequestHeader]: "1" };
    await page.evaluate(`(() => {
      window.heldAnswers = Promise.all([
        ${answerOf(mePath, held)},
        ${answerOf(projectsPath, held)},
      ]);
    })()`);
    await expect
      .poll(() => [me.reachedTheNetwork(), projects.reachedTheNetwork()])
      .toEqual([true, true]);

    await installApiSession(page, second.api);
    expect(await answerTo(page, mePath)).toMatchObject({
      status: 200,
      savedAnswer: null,
      body: { id: second.user.id },
    });
    await expect
      .poll(async () =>
        (await savedApiAnswersInFull(page)).find(({ key }) => key === mePath),
      )
      .toMatchObject({ body: expect.stringContaining(second.user.id) });
    expect(await answerTo(page, projectsPath, second.user.id)).toMatchObject({
      status: 200,
      savedAnswer: null,
    });
    await expect
      .poll(() => savedApiAnswers(page))
      .toEqual(expect.arrayContaining([mePath, projectsPath]));

    me.release();
    projects.release();
    expect(await page.evaluate<HeldAnswer[]>("window.heldAnswers")).toEqual([
      { status: 503, savedAnswer: null, body: serviceUnavailable },
      "failed",
    ]);
  });

  test("the worker removes the saved answer header from a session route's answer", async ({
    page,
    context,
  }) => {
    await page.goto("/sign-in");
    await untilControlled(page);
    const sessionRoute = "/api/v1/auth/answered-by-the-test";
    await context.route(`**${sessionRoute}`, (route) =>
      route.fulfill({
        status: 200,
        headers: { "resolay-saved-answer": "network" },
        json: {},
      }),
    );
    expect(await answerTo(page, sessionRoute)).toEqual({
      status: 200,
      savedAnswer: null,
      body: {},
    });
  });

  test("a navigation that answers 5xx opens the app shell", async ({
    page,
    context,
  }) => {
    const title = `Dry the boots ${uniqueSuffix(8)}`;
    const reader = await readerHolding(title);
    await signInWithTheWorker(page, reader.api);
    await expect(page.getByRole("link", { name: title })).toBeVisible();

    let navigationsAnswered = 0;
    await context.route("**/my-tasks/assigned", async (route) => {
      navigationsAnswered += 1;
      await route.fulfill({ status: 502, body: "Bad gateway" });
    });
    await page.goto("/my-tasks/assigned");
    await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    await expect(page.getByText("Bad gateway")).toHaveCount(0);
    expect(navigationsAnswered).toBe(1);
  });
});

test.describe("projects offline", () => {
  for (const screen of ["list", "updates"] as const) {
    test(`a saved project ${screen} keeps the newer view when a read fails`, async ({
      page,
      context,
      browserName,
    }) => {
      test.skip(
        browserName !== "chromium",
        "Only Chromium exposes the service worker's own requests for routing.",
      );
      const team = await hullTeam("private", []);
      const { api, reader } = await readerOf([team]);
      const outcome = await api.request(createOutcomeRoute, {
        body: { name: "Earlier project name", leadTeamId: team.id },
      });
      const params = { id: outcome.id };
      const add = (body: string, health: "onTrack" | "atRisk") =>
        reader.api.request(createOutcomeUpdateRoute, {
          params,
          body: { body, health },
        });
      await add("Earlier update", "onTrack");
      const address =
        screen === "list"
          ? "/api/v1/outcomes"
          : `/api/v1/outcomes/${outcome.id}/updates`;
      const oldText =
        screen === "list" ? "Earlier project name" : "Earlier update";
      const newText = screen === "list" ? "Newer project name" : "Newer update";
      const text = (name: string) =>
        screen === "list"
          ? page.getByRole("link", { name, exact: true })
          : page.getByText(name, { exact: true });
      const saved = async () =>
        (await savedApiAnswersInFull(page)).find(({ key }) =>
          key.startsWith(`${address}?`),
        );
      await signInWithTheWorker(page, reader.api);
      await stopFollowingChanges(page);
      await page.goto(
        screen === "list" ? "/projects" : `/project/${outcome.id}`,
      );
      await expect(text(oldText)).toBeVisible();
      await expect
        .poll(saved)
        .toMatchObject({ body: expect.stringContaining(oldText) });
      const earlier = await saved();
      if (!earlier) throw new Error("Missing saved project data");
      if (screen === "list")
        await api.request(updateOutcomeRoute, {
          params,
          body: { name: newText },
        });
      else await add(newText, "atRisk");
      await returnToWindow(page);
      await expect(text(newText)).toBeVisible();
      await expect
        .poll(saved)
        .toMatchObject({ body: expect.stringContaining(newText) });
      await page.evaluate(async ({ key, body }) => {
        const cache = await caches.open("resolay-api-2");
        await cache.put(
          key,
          new Response(body, {
            headers: { "content-type": "application/json" },
          }),
        );
      }, earlier);
      await context.route(
        (url) => url.pathname === address,
        (route) =>
          route.request().serviceWorker()
            ? route.fulfill({ status: 503 })
            : route.fallback(),
      );
      const fallback = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === address &&
          response.headers()["resolay-saved-answer"] === "server",
      );
      await returnToWindow(page);
      await (await fallback).finished();
      if (screen === "updates") {
        await page.getByRole("button", { name: "Write update" }).click();
        await expect(page.getByRole("dialog").getByLabel("Health")).toHaveValue(
          "atRisk",
        );
        await page.keyboard.press("Escape");
      }
      await expect(text(newText)).toBeVisible();
    });
  }
  test("a project update preview asks to retry when the current update cannot load", async ({
    page,
    context,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Only Chromium exposes the service worker's own requests for routing.",
    );
    const team = await hullTeam("private", []);
    const { api, reader } = await readerOf([team]);
    const outcome = await api.request(createOutcomeRoute, {
      body: { name: "Project with updates", leadTeamId: team.id },
    });
    const add = (body: string) =>
      reader.api.request(createOutcomeUpdateRoute, {
        params: { id: outcome.id },
        body: { body, health: "onTrack" },
      });
    const earlier = await add("Earlier preview");
    await add("Current preview");
    await signInWithTheWorker(page, reader.api);
    await page.goto("/projects");
    const preview = page.getByRole("button", {
      name: /latest update for Project with updates/,
    });
    await expect(preview).toBeVisible();
    const address = `/api/v1/outcomes/${outcome.id}/updates`;
    await page.evaluate(
      async ({ address, earlier }) => {
        const cache = await caches.open("resolay-api-2");
        await cache.put(
          `${address}?limit=1`,
          Response.json({ data: [earlier], nextCursor: null }),
        );
      },
      { address, earlier },
    );
    await context.route(
      (url) => url.pathname === address,
      (route) =>
        route.request().serviceWorker()
          ? route.fulfill({ status: 503 })
          : route.fallback(),
    );
    const fallback = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === address &&
        response.headers()["resolay-saved-answer"] === "server",
    );
    await preview.click();
    await (await fallback).finished();
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(page.getByText("Earlier preview")).toHaveCount(0);
  });

  test("a saved project opens offline with editable text and unavailable server writes", async ({
    page,
    context,
    browserName,
  }) => {
    skipWhereTheWorkerCannotGoOffline(browserName);
    const suffix = uniqueSuffix(8);
    const projectName = `Harbor Dredging ${suffix}`;
    const taskTitle = `Inspect dredge pump ${suffix}`;
    const updateBody = `Soundings completed for berth 4 ${suffix}.`;
    const team = await hullTeam("private", []);
    const { api, reader } = await readerOf([team]);
    const outcome = await api.request(createOutcomeRoute, {
      body: { name: projectName, leadTeamId: team.id, state: "started" },
    });
    await api.request(createTaskRoute, {
      body: { projectId: team.id, title: taskTitle, outcomeId: outcome.id },
    });
    await reader.api.request(createOutcomeUpdateRoute, {
      params: { id: outcome.id },
      body: { health: "onTrack", body: updateBody },
    });
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, reader.api);
    await page.goto("/projects");
    await expect(page.getByRole("link", { name: projectName })).toBeVisible();
    await page.getByRole("link", { name: projectName }).click();
    await expect(page.getByLabel("Project name")).toHaveValue(projectName);
    const description = page.getByRole("textbox", { name: "Description" });
    await expect(description).toBeEditable();
    await expect(page.getByText(updateBody)).toBeVisible();
    await expect(page.getByRole("link", { name: taskTitle })).toBeVisible();
    await untilTheWorkerHasSaved(page, unsaved, [
      "/api/v1/outcomes",
      `/api/v1/outcomes/${outcome.id}`,
      `/api/v1/outcomes/${outcome.id}/updates`,
      "/api/v1/tasks",
      "/api/v1/view-preferences?viewType=outcomeTasks",
    ]);

    await setWorkerOffline(context, true);
    await page.reload();
    await expect(offlineBanner(page)).toBeVisible();
    await expect(page.getByLabel("Project name")).toHaveValue(projectName);
    await expect(page.getByLabel("Project name")).toBeEditable();
    await expect(description).toBeEditable();
    await expect(page.getByText(updateBody)).toBeVisible();
    await expect(page.getByRole("link", { name: taskTitle })).toBeVisible();
    for (const name of [
      /^State:/,
      /^Lead:/,
      /^Lead team:/,
      /^Add team$/,
      /^Project actions$/,
      /^Write update$/,
    ]) {
      const control = page.getByRole("button", { name });
      await expect(control).toHaveAttribute("aria-disabled", "true");
      await expect(control).toHaveAccessibleDescription("You're offline");
      await control.click({ force: true });
    }
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Update actions" }).click();
    const updateMenu = page.getByRole("menu");
    await expect(
      updateMenu.getByRole("menuitem", { name: "Copy as Markdown" }),
    ).toBeVisible();
    for (const label of ["Edit update", "Delete update"]) {
      await expect(
        updateMenu.getByRole("menuitem", { name: label }),
      ).toHaveAttribute("aria-disabled", "true");
    }
    await page.keyboard.press("Escape");

    await page.goto("/projects");
    await page.reload();
    await expect(offlineBanner(page)).toBeVisible();
    await expect(page.getByRole("link", { name: projectName })).toBeVisible();
    const createProject = page.getByRole("button", { name: "Create project" });
    await expect(createProject).toHaveAttribute("aria-disabled", "true");
    await expect(createProject).toHaveAccessibleDescription("You're offline");
    await createProject.click({ force: true });
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.keyboard.press("c");
    const compose = page.getByRole("dialog", { name: "New task" });
    await compose.getByRole("textbox", { name: "Title" }).fill("Tunnel draft");
    await compose.getByLabel("Due date").fill("2027-01-06");
    await compose
      .getByRole("button", { name: "Create task", exact: true })
      .click();
    await expect(compose.getByRole("alert")).toHaveText(
      "You're offline. Your task may not have been created. Your draft is kept in New task, and sending it again does not create it twice.",
    );
    await page.keyboard.press("Escape");
    await expect(compose).toHaveCount(0);
    await page.keyboard.press("c");
    await expect(compose.getByRole("textbox", { name: "Title" })).toHaveValue(
      "Tunnel draft",
    );
    await expect(compose.getByLabel("Due date")).toHaveValue("2027-01-06");
  });

  test("after another account signs in on the same browser, the first person's project list and project page do not open offline", async ({
    page,
    context,
    browserName,
  }) => {
    skipWhereTheWorkerCannotGoOffline(browserName);
    const suffix = uniqueSuffix(8);
    const projectName = `Private Launch ${suffix}`;
    const updateBody = `Confidential launch readiness ${suffix}.`;
    const firstTeam = await hullTeam("private", []);
    const secondTeam = await hullTeam("private", []);
    const { api, reader: first } = await readerOf([firstTeam]);
    const { reader: second } = await readerOf([secondTeam]);
    const outcome = await api.request(createOutcomeRoute, {
      body: { name: projectName, leadTeamId: firstTeam.id },
    });
    await first.api.request(createOutcomeUpdateRoute, {
      params: { id: outcome.id },
      body: { health: "onTrack", body: updateBody },
    });
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, first.api);
    await page.goto("/projects");
    await expect(page.getByRole("link", { name: projectName })).toBeVisible();
    await page.getByRole("link", { name: projectName }).click();
    await expect(page.getByText(updateBody)).toBeVisible();
    await untilTheWorkerHasSaved(page, unsaved, [
      "/api/v1/outcomes",
      `/api/v1/outcomes/${outcome.id}`,
      `/api/v1/outcomes/${outcome.id}/updates`,
    ]);

    await page.goto("/appearance.js");
    await untilControlled(page);
    await installApiSession(page, second.api);
    expect((await answerTo(page, "/api/v1/me")).status).toBe(200);
    await expect
      .poll(() => savedOutsideTheAppShell(page))
      .not.toContain(`/api/v1/outcomes/${outcome.id}`);
    const secondPage = await context.newPage();
    await page.close();
    const secondUnsaved = savingOf(secondPage);
    await secondPage.goto("/projects");
    await expect(
      secondPage.getByRole("heading", { name: "Projects" }),
    ).toBeVisible();
    await untilTheWorkerHasSaved(secondPage, secondUnsaved, [
      "/api/v1/me",
      "/api/v1/outcomes",
    ]);

    await setWorkerOffline(context, true);
    await secondPage.reload();
    await expect(offlineBanner(secondPage)).toBeVisible();
    await expect(secondPage.getByText(projectName)).toHaveCount(0);
    await secondPage.goto(`/project/${outcome.id}`);
    await expect(notAvailable(secondPage)).toBeVisible();
    await expect(secondPage.getByText(projectName)).toHaveCount(0);
    await expect(secondPage.getByText(updateBody)).toHaveCount(0);
  });

  test("a project that the person lost access to is removed from saved data after the server refuses it", async ({
    page,
    context,
    browserName,
  }) => {
    skipWhereTheWorkerCannotGoOffline(browserName);
    const suffix = uniqueSuffix(8);
    const projectName = `Restricted Plan ${suffix}`;
    const updateBody = `Restricted milestone note ${suffix}.`;
    const leadTeam = await hullTeam("private", []);
    const team = await hullTeam("private", []);
    const { api, reader } = await readerOf([team]);
    const outcome = await api.request(createOutcomeRoute, {
      body: {
        name: projectName,
        leadTeamId: leadTeam.id,
        teamIds: [leadTeam.id, team.id],
      },
    });
    await reader.api.request(createOutcomeUpdateRoute, {
      params: { id: outcome.id },
      body: { health: "onTrack", body: updateBody },
    });
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, reader.api);
    await page.goto("/projects");
    await expect(page.getByRole("link", { name: projectName })).toBeVisible();
    await page.getByRole("link", { name: projectName }).click();
    await expect(page.getByText(updateBody)).toBeVisible();
    await untilTheWorkerHasSaved(page, unsaved, [
      "/api/v1/outcomes",
      `/api/v1/outcomes/${outcome.id}`,
      `/api/v1/outcomes/${outcome.id}/updates`,
    ]);

    await api.request(updateOutcomeRoute, {
      params: { id: outcome.id },
      headers: { "if-match": `"${outcome.version}"` },
      body: { teamIds: [leadTeam.id] },
    });
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Not found" }),
    ).toBeVisible();
    await expect
      .poll(async () => JSON.stringify(await savedApiAnswersInFull(page)))
      .not.toContain(outcome.id);

    await setWorkerOffline(context, true);
    await page.reload();
    await expect(offlineBanner(page)).toBeVisible();
    await expect(notAvailable(page)).toBeVisible();
    await expect(page.getByText(projectName)).toHaveCount(0);
    await expect(page.getByText(updateBody)).toHaveCount(0);
    await page.goto("/projects");
    await expect(notAvailable(page)).toBeVisible();
    await expect(page.getByText(projectName)).toHaveCount(0);
  });
});

test.describe("projects outside UTC", () => {
  test.use({ timezoneId: "Asia/Tokyo" });

  test("in Asia/Tokyo, projects and project pages open offline, accepted changes stay saved, and overdue follows Tokyo day", async ({
    page,
    context,
    browserName,
  }) => {
    skipWhereTheWorkerCannotGoOffline(browserName);
    const suffix = uniqueSuffix(8);
    const projectName = `Tokyo Cutover ${suffix}`;
    const renamed = `Tokyo Cutover Updated ${suffix}`;
    const team = await hullTeam("private", []);
    const { api, reader } = await readerOf([team]);
    const outcome = await api.request(createOutcomeRoute, {
      body: { name: projectName, leadTeamId: team.id, state: "started" },
    });
    const tokyoToday = new Date().toLocaleDateString("sv-SE", {
      timeZone: "Asia/Tokyo",
    });
    const tokyoYesterday = new Date(Date.parse(tokyoToday) - 86_400_000)
      .toISOString()
      .slice(0, 10);
    await api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        title: `Overdue in Tokyo ${suffix}`,
        outcomeId: outcome.id,
        dueOn: tokyoYesterday,
      },
    });
    await api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        title: `Due today in Tokyo ${suffix}`,
        outcomeId: outcome.id,
        dueOn: tokyoToday,
      },
    });

    const requestedUrls: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/v1/outcomes")) requestedUrls.push(req.url());
    });
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, reader.api);

    await page.goto("/projects");
    const row = page.locator("tbody tr", { hasText: projectName });
    await expect(row).toBeVisible();
    await expect(row).toContainText("1 overdue");
    expect(
      requestedUrls.some(
        (u) =>
          u.includes("/api/v1/outcomes?") &&
          u.includes("timeZone=Asia%2FTokyo"),
      ),
    ).toBe(true);

    await row.getByRole("link", { name: projectName }).click();
    await expect(page.getByLabel("Project name")).toHaveValue(projectName);
    await expect(
      page.getByRole("link", { name: "1 overdue", exact: true }),
    ).toBeVisible();
    expect(
      requestedUrls.some(
        (u) =>
          u.includes(`/api/v1/outcomes/${outcome.id}`) &&
          u.includes("timeZone=Asia%2FTokyo"),
      ),
    ).toBe(true);

    await untilTheWorkerHasSaved(page, unsaved, [
      "/api/v1/outcomes",
      `/api/v1/outcomes/${outcome.id}`,
      "/api/v1/tasks",
      "/api/v1/view-preferences?viewType=outcomeTasks",
    ]);

    await setWorkerOffline(context, true);
    await page.reload();
    await expect(offlineBanner(page)).toBeVisible();
    await expect(page.getByLabel("Project name")).toHaveValue(projectName);
    await expect(
      page.getByRole("link", { name: "1 overdue", exact: true }),
    ).toBeVisible();

    await page.goto("/projects");
    await page.reload();
    await expect(offlineBanner(page)).toBeVisible();
    await expect(
      page.locator("tbody tr", { hasText: projectName }),
    ).toContainText("1 overdue");

    await setWorkerOffline(context, false);
    await page.goto(`/project/${outcome.id}`);
    const nameField = page.getByLabel("Project name");
    await expect(nameField).toHaveValue(projectName);
    const savedDetail = page.waitForResponse(
      (res) =>
        res.request().method() === "GET" &&
        res.url().includes(`/api/v1/outcomes/${outcome.id}`) &&
        res.url().includes("timeZone=Asia%2FTokyo") &&
        res.ok(),
    );
    await nameField.fill(renamed);
    await nameField.press("Enter");
    await savedDetail;
    await expect(nameField).toHaveValue(renamed);
    const savedDisplay = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().endsWith("/api/v1/view-preferences") &&
        res.ok(),
    );
    const refreshedDisplay = page.waitForResponse(
      (res) =>
        res.request().method() === "GET" &&
        res.url().includes("/api/v1/view-preferences?viewType=outcomeTasks") &&
        res.ok(),
    );
    await page.getByRole("button", { name: "Display options" }).click();
    await page
      .getByRole("menu", { name: "Display options" })
      .getByRole("group", { name: "Grouping" })
      .getByRole("menuitemradio", { name: "Priority", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await savedDisplay;
    await refreshedDisplay;
    await untilTheWorkerHasSaved(page, unsaved, [
      `/api/v1/outcomes/${outcome.id}`,
      "/api/v1/view-preferences?viewType=outcomeTasks",
    ]);

    await setWorkerOffline(context, true);
    await page.reload();
    await expect(offlineBanner(page)).toBeVisible();
    await expect(page.getByLabel("Project name")).toHaveValue(renamed);
    await expect(
      page.getByRole("link", { name: "1 overdue", exact: true }),
    ).toBeVisible();
    await expect(page.locator("#project-tasks section h2").first()).toHaveText(
      /^No priority\s*2$/,
    );
  });
});

for (const large of [false, true])
  test(
    large
      ? "Active and Backlog stay offline when All outgrows its saved copy"
      : "All, Active and Backlog keep separate lists after the tab closes offline",
    async ({ page, context, browserName }) => {
      skipWhereTheWorkerCannotGoOffline(browserName);
      const project = await hullTeam("private", ["Sand", "Paint"]);
      const { reader, api } = await readerOf([project]);
      const { key } = project;
      const statuses = await api.request(listStatusesRoute, {
        params: { key },
      });
      const todo = statuses.data.find((s) => s.type === "unstarted");
      if (!todo) throw new Error("Missing Todo status");
      await api.request(createTaskRoute, {
        body: {
          projectId: project.id,
          statusId: todo.id,
          title: `Launch the hull ${key.replace("HULL", "")}`,
        },
      });
      await signInWithTheWorker(page, reader.api);
      await openTheHull(page, project, 3);
      const choose = (name: string) =>
        page
          .getByRole("group", { name: "Team views" })
          .getByRole("link", { name, exact: true })
          .click();
      for (const [view, size] of [
        ["Active", 1],
        ["Backlog", 2],
      ] as const) {
        await choose(view);
        await expect(hullRows(page, project)).toHaveCount(size);
        await expect.poll(() => storedLists(page)).toContainEqual([key, size]);
      }
      if (large) {
        await page.goto(`/teams/${key}?priority=1`);
        await expect(hullRows(page, project)).toHaveText(/^Paint/);
        const refresh = await page.evaluateHandle((key) => {
          const send = window.fetch;
          const post = ServiceWorker.prototype.postMessage;
          const sizes: (number | null)[] = [];
          ServiceWorker.prototype.postMessage = function (...args) {
            const [message] = args;
            if (message?.team === key) {
              const rows: { title: string }[] | null = message.shown[0][1];
              if (
                rows === null ||
                rows.some(({ title }) => title === "Edited hull task")
              )
                sizes.push(rows?.length ?? null);
            }
            return Reflect.apply(post, this, args);
          };
          let large = false;
          let changed = false;
          window.fetch = async (input, init) => {
            const request = new Request(input, init);
            const url = new URL(request.url);
            if (
              url.pathname === "/api/v1/events" &&
              url.searchParams.has("changesOnly")
            ) {
              const events = { data: [], lastSeq: 0, changed };
              changed = false;
              return Response.json(events);
            }
            const response = await send(request);
            if (
              !large ||
              url.pathname !== "/api/v1/tasks" ||
              url.searchParams.get("project") !== key ||
              url.searchParams.has("statusType")
            )
              return response;
            const { data } = await response.json();
            const rows = Array.from({ length: 2001 }, (_, i) => ({
              ...data[0],
              id: crypto.randomUUID(),
              identifier: `${key}-${i + 1}`,
              priority: i === 2000 ? 1 : 0,
              title:
                i === 2000 ? "Last task in the refreshed list" : data[0].title,
            }));
            return Response.json({ data: rows, nextCursor: null });
          };
          return {
            sizes,
            grow: (grown: boolean) => {
              large = grown;
              changed = true;
              window.dispatchEvent(new Event("visibilitychange"));
            },
          };
        }, key);
        const edited = page.getByRole("link", { name: "Edited hull task" });
        const last = page.getByRole("link", {
          name: "Last task in the refreshed list",
        });
        const {
          data: [paint],
        } = await api.request(listTasksRoute, {
          query: { project: key, priority: 1 },
        });
        if (!paint) throw new Error("Missing Paint task");
        await api.request(updateTaskRoute, {
          params: { ref: paint.identifier },
          body: { title: "Edited hull task" },
        });
        await refresh.evaluate(({ grow }) => grow(false));
        await expect(edited).toBeVisible();
        expect(await storedLists(page)).toContainEqual([key, 3]);
        await refresh.evaluate(({ grow }) => grow(true));
        await expect(last).toBeVisible();
        await expect.poll(() => storedLists(page)).not.toContainEqual([key, 3]);
        expect(await refresh.evaluate(({ sizes }) => sizes)).toEqual([null]);
        await refresh.evaluate(({ grow }) => grow(false));
        await expect(edited).toBeVisible();
        await expect.poll(() => storedLists(page)).toContainEqual([key, 3]);
        expect(await refresh.evaluate(({ sizes }) => sizes)).toEqual([null, 3]);
        await refresh.evaluate(({ grow }) => grow(true));
        await expect(last).toBeVisible();
        await expect.poll(() => storedLists(page)).not.toContainEqual([key, 3]);
      }
      await setWorkerOffline(context, true);
      const tab = await context.newPage();
      await page.close();
      for (const [path, size] of [
        ["/active", 1],
        ["/backlog", 2],
        ["", 3],
      ] as const) {
        await tab.goto(`/teams/${key}${path}`);
        if (large && !path) {
          await expect(notAvailable(tab)).toBeVisible();
          await expect(hullRows(tab, project)).toHaveCount(0);
        } else {
          await expect(offlineBanner(tab)).toBeVisible();
          await expect(hullRows(tab, project)).toHaveCount(size);
        }
      }
    },
  );
