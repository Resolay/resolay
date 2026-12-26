import { randomBytes } from "node:crypto";
import {
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listNotificationsRoute,
  listTasksRoute,
  listViewPreferencesRoute,
  loginRoute,
  type Project,
  removeProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { offlineRuleFor, offlineTeamListLimit } from "../src/offline.ts";
import { signedInApi } from "./api.ts";
import { details, readAcmeWebFromGitHub } from "./github-details.ts";
import { admin, serverUrl } from "./instance.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import {
  type BrowserContext,
  expect,
  type Page,
  type Route,
  test,
} from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const offlineMessage = "You're offline. Showing saved data.";
const commentNotSent =
  "You're offline. Your comment may not have been sent. Your text is kept, and sending it again does not post it twice.";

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

async function nextRead(page: Page, path: string) {
  const response = await page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === path,
  );
  await response.finished();
}

function answerTo(
  page: Page,
  path: string,
): Promise<{ status: number; savedAnswer: string | null; body: unknown }> {
  return page.evaluate(`(async () => {
    const response = await fetch(${JSON.stringify(path)});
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
        return {
          key: pathname + search,
          status: answer.status,
          body: await answer.text(),
        };
      }),
    );
    return saved.sort((one, other) => one.key.localeCompare(other.key));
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
  await page.evaluate(`fetch(${JSON.stringify(lastInTheWriteQueue)})`);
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
    if (response.ok() && savable !== null) {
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
  await signInWithTheWorker(page, reader.credentials);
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

  expect(await answerTo(page, path)).toMatchObject({ status: 200 });
  await untilTheWorkerHasSaved(page, saving, [path]);
  await context.setOffline(true);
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
  const title = `Fold the map ${randomBytes(4).toString("hex")}`;
  const reader = await readerHolding(title);
  const unsaved = savingOf(page);
  await signInWithTheWorker(page, reader.credentials);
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

  await context.setOffline(true);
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
  skipWhereTheWorkerCannotGoOffline(browserName);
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
  await expect(page.getByRole("alert")).toHaveText(commentNotSent);

  await context.setOffline(false);
  await expect(offlineBanner(page)).toBeHidden();
  await page.reload();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Activity" }),
  ).not.toContainText("Written without a network");
  await expect(
    page.getByRole("textbox", { name: "Comment", exact: true }),
  ).toHaveText("Written without a network");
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

test("a page whose list is refused because the session ended clears the person's saved data", async ({
  page,
}) => {
  const reader = await readerHolding("Sweep the porch");
  await page.clock.setFixedTime(Date.now());
  await signInWithTheWorker(page, reader.credentials);
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toEqual(expect.arrayContaining(["/api/v1/me", "/api/v1/labels"]));

  await page.context().clearCookies();
  await page.getByRole("link", { name: "Projects", exact: true }).click();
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

test("after signing out, the next visit offline shows none of the person's tasks", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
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
  skipWhereTheWorkerCannotGoOffline(browserName);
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
    `/api/v1/tasks/${first}?include=relay,graph,pullRequests`,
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

async function newTeam(titles: string[]) {
  const { api } = await workspace();
  const project = await api.request(createProjectRoute, {
    body: {
      key: `KEEP${randomBytes(3).toString("hex").toUpperCase()}`,
      name: "Boat house",
      visibility: "private",
    },
  });
  const left = [...titles];
  const createTheNext = async () => {
    for (let title = left.shift(); title; title = left.shift()) {
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title },
      });
    }
  };
  await Promise.all(Array.from({ length: 4 }, createTheNext));
  return { api, project, reader: await newReader(api, project) };
}

const teamListOf = ({ key }: Project) =>
  `/api/v1/tasks?project=${key}&sort=priority&limit=200`;

const taskLink = (page: Page, title: string) =>
  page.getByRole("main").getByRole("link", { name: title });

async function visitTheTeam(
  page: Page,
  { project, reader }: Awaited<ReturnType<typeof newTeam>>,
  title: string,
) {
  const unsaved = savingOf(page);
  await signInWithTheWorker(page, reader.credentials);
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await page.goto(`/teams/${project.key}`);
  await expect(taskLink(page, title)).toBeVisible();
  await untilTheWorkerHasSaved(page, unsaved, [
    teamListOf(project),
    "/api/v1/view-preferences",
  ]);
}

async function newTabOffline(page: Page, path: string) {
  const context = page.context();
  await page.close();
  await context.setOffline(true);
  const tab = await context.newPage();
  await tab.goto(path);
  await expect(offlineBanner(tab)).toBeVisible();
  return tab;
}

const moreTasksExist = (page: Page) => page.getByText("More tasks exist.");

test("a team's list, its board and a filtered list open offline in a new tab, and the current list shows back online", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const team = await newTeam(["Paint the hull", "Dry the sails"]);
  const { api, project } = team;
  const { data } = await api.request(listTasksRoute, {
    query: { project: project.key },
  });
  const hull = data.find(({ title }) => title === "Paint the hull");
  await api.request(updateTaskRoute, {
    params: { ref: hull?.identifier ?? "" },
    body: { priority: 1 },
  });
  await visitTheTeam(page, team, "Paint the hull");

  const tab = await newTabOffline(page, `/teams/${project.key}`);
  await expect(taskLink(tab, "Paint the hull")).toBeVisible();
  await expect(taskLink(tab, "Dry the sails")).toBeVisible();
  await expect(moreTasksExist(tab)).toHaveCount(0);

  await tab.goto(`/teams/${project.key}?view=board`);
  const board = tab.getByRole("region", { name: "Board" });
  await expect(
    board.getByRole("link", { name: "Dry the sails" }),
  ).toBeVisible();

  await tab.goto(`/teams/${project.key}?priority=1`);
  await expect(taskLink(tab, "Paint the hull")).toBeVisible();
  await expect(taskLink(tab, "Dry the sails")).toHaveCount(0);

  await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Oil the winch", priority: 1 },
  });
  await context.setOffline(false);
  await expect(taskLink(tab, "Oil the winch")).toBeVisible({ timeout: 20_000 });
  await expect(offlineBanner(tab)).toBeHidden();
});

test("a team list of more than one page opens offline with its first page, says that more tasks exist and shows no total, until it is complete again", async ({
  page,
  context,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  test.slow();
  const team = await newTeam(
    Array.from({ length: 201 }, (_, index) => `Plank ${index + 1}.`),
  );
  await visitTheTeam(page, team, "Plank 1.");
  const rows = (tab: Page) => tab.getByRole("main").locator("a[data-row]");
  const total = (tab: Page) =>
    tab.getByRole("main").getByText("201", { exact: true });
  await expect(rows(page)).toHaveCount(201);
  await expect(total(page).first()).toBeVisible();
  await expect(moreTasksExist(page)).toHaveCount(0);

  await context.setOffline(true);
  const navigation = page.getByRole("navigation", { name: "Main" });
  await navigation.getByRole("link", { name: "My tasks" }).click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await page.clock.setFixedTime(Date.now() + 60_000);
  const readAgain = page.waitForResponse(
    (response) => pathAndQuery(response.url()) === teamListOf(team.project),
  );
  await navigation.getByRole("link", { name: team.project.name }).click();
  await (await readAgain).finished();
  await expect(rows(page)).toHaveCount(201);
  await expect(moreTasksExist(page)).toHaveCount(0);

  const tab = await newTabOffline(page, `/teams/${team.project.key}`);
  await expect(rows(tab)).toHaveCount(200);
  await expect(moreTasksExist(tab)).toHaveText(
    "Only the first 200 tasks of this list are saved. More tasks exist.",
  );
  await expect(
    tab.getByRole("main").getByText("200", { exact: true }),
  ).toHaveCount(1);

  await context.setOffline(false);
  await expect(rows(tab)).toHaveCount(201, { timeout: 20_000 });
  await expect(moreTasksExist(tab)).toHaveCount(0);
});

test("the worker keeps the last team lists up to its limit, so one more drops the list seen longest ago", async ({
  page,
}) => {
  const { api } = await workspace();
  const lists: string[] = [];
  for (let each = 0; each <= offlineTeamListLimit; each++) {
    const project = await api.request(createProjectRoute, {
      body: {
        key: `ROW${randomBytes(3).toString("hex").toUpperCase()}`,
        name: `Rowing ${each}`,
      },
    });
    lists.push(teamListOf(project));
  }
  const [first = "", second = "", ...rest] = lists;
  const last = rest.at(-1) ?? "";
  await signInWithTheWorker(page, admin);
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  const see = (paths: string[]) =>
    page.evaluate(`(async () => {
      for (const path of ${JSON.stringify(paths)}) await (await fetch(path)).text();
    })()`);
  const savedLists = async () =>
    (await savedApiAnswers(page)).filter((key) => lists.includes(key));
  await see([first, second, ...rest.slice(0, -1)]);
  await see([second]);
  const lastInTheWriteQueue = "/api/v1/projects?limit=1";
  await see([lastInTheWriteQueue]);
  await expect.poll(() => savedApiAnswers(page)).toContain(lastInTheWriteQueue);
  expect(await savedLists()).toHaveLength(offlineTeamListLimit);

  await see([first, last]);
  await expect
    .poll(savedLists)
    .toEqual(lists.filter((list) => list !== rest[0]).sort());
});

test("signing out removes the kept team list", async ({
  page,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const team = await newTeam(["Coil the ropes"]);
  await visitTheTeam(page, team, "Coil the ropes");
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect
    .poll(() => savedOutsideTheAppShell(page))
    .toEqual(["/api/v1/instance"]);

  const tab = await newTabOffline(page, `/teams/${team.project.key}`);
  await expect(
    tab.getByRole("heading", { name: "Something went wrong" }),
  ).toBeVisible();
  await expect(tab.getByText("Coil the ropes")).toHaveCount(0);
});

test("a second account in the same browser does not open the team list that the first one saw", async ({
  page,
  browserName,
}) => {
  skipWhereTheWorkerCannotGoOffline(browserName);
  const team = await newTeam(["Scrub the deck"]);
  const second = await newReader(team.api, team.project);
  await visitTheTeam(page, team, "Scrub the deck");
  await page.goto("/favicon.svg");
  await page.evaluate(
    `fetch(${JSON.stringify(loginRoute.path)}, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: ${JSON.stringify(JSON.stringify(second.credentials))},
    })`,
  );
  await expect
    .poll(() => savedApiAnswers(page))
    .not.toContain(teamListOf(team.project));
  await page.goto("/my-tasks/assigned");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expect
    .poll(() => savedApiAnswers(page))
    .toEqual(
      expect.arrayContaining(["/api/v1/me", "/api/v1/projects?limit=200"]),
    );

  const tab = await newTabOffline(page, `/teams/${team.project.key}`);
  await expect(tab.getByText("Scrub the deck")).toHaveCount(0);
  expect(await savedApiAnswers(tab)).not.toContain(teamListOf(team.project));
});

for (const { when, tabStaysOpen } of [
  { when: "while its page is open", tabStaysOpen: true },
  { when: "while no tab is open", tabStaysOpen: false },
]) {
  test(`a team that the person can no longer see ${when} does not open offline once the browser has read the teams again`, async ({
    page,
    context,
    browserName,
  }) => {
    skipWhereTheWorkerCannotGoOffline(browserName);
    const team = await newTeam(["Patch the dinghy"]);
    const { api, project, reader } = team;
    await visitTheTeam(page, team, "Patch the dinghy");
    if (!tabStaysOpen) await page.close();
    await api.request(removeProjectMemberRoute, {
      params: { key: project.key, actorId: reader.user.id },
    });
    const open = tabStaysOpen ? page : await context.newPage();
    if (!tabStaysOpen) await open.goto("/my-tasks/assigned");
    await expect(
      open.getByRole("heading", {
        name: tabStaysOpen ? "Not found" : "My tasks",
      }),
    ).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => savedApiAnswers(open))
      .not.toContain(teamListOf(project));

    const tab = await newTabOffline(open, `/teams/${project.key}`);
    await expect(
      tab.getByRole("heading", { name: "Something went wrong" }),
    ).toBeVisible();
    await expect(tab.getByText("Patch the dinghy")).toHaveCount(0);
  });
}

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
  const title = `Print the map ${randomBytes(4).toString("hex")}`;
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
  await signInWithTheWorker(page, reader.credentials);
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
  await context.setOffline(true);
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
    const title = `Pitch the tent ${randomBytes(4).toString("hex")}`;
    const reader = await readerHolding(title);
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, reader.credentials);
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
      const title = `Mend the net ${randomBytes(4).toString("hex")}`;
      const reader = await readerHolding(title);
      const unsaved = savingOf(page);
      await signInWithTheWorker(page, reader.credentials);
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
    const title = `Sort the buoys ${randomBytes(4).toString("hex")}`;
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
    await signInWithTheWorker(page, reader.credentials);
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
      menu.getByRole("menuitemradio", { name: "Status" }),
    ).toBeChecked();
    expect(
      await reader.api.request(listViewPreferencesRoute, { query: options }),
    ).toEqual({ data: [] });
  });

  test("when the network drops while navigator.onLine stays true, the offline banner shows and a comment fails with the offline message and is not sent", async ({
    page,
    context,
  }) => {
    const title = `Charge the lantern ${randomBytes(4).toString("hex")}`;
    const reader = await readerHolding(title);
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, reader.credentials);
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

    const writesThatLeftThePage: string[] = [];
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
        writesThatLeftThePage.push(request.url());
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
    await expect(page.getByRole("alert")).toHaveText(commentNotSent);
    expect(writesThatLeftThePage).toEqual([]);
    await page.evaluate(
      `fetch(${JSON.stringify(createTaskRoute.path)}, { method: "POST" }).catch(() => {})`,
    );
    expect(writesThatLeftThePage).toEqual([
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
    const { data: timeline } = await reader.api.request(getTaskTimelineRoute, {
      params: { ref: taskAnswer.replace("/api/v1/tasks/", "") },
    });
    expect(timeline.filter((item) => item.kind === "comment")).toEqual([]);
  });

  test("a 5xx without a saved answer passes through without the saved answer header, and a 5xx on /me answers the saved person and keeps what is saved", async ({
    page,
    context,
  }) => {
    const title = `Refill the stove ${randomBytes(4).toString("hex")}`;
    const reader = await readerHolding(title);
    const unsaved = savingOf(page);
    await signInWithTheWorker(page, reader.credentials);
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    await untilTheWorkerHasSaved(page, unsaved, [
      "/api/v1/instance",
      "/api/v1/me",
      "/api/v1/tasks",
      unreadBadgeAnswer,
    ]);
    const savedBefore = await savedApiAnswersInFull(page);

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
    expect(await savedApiAnswersInFull(page)).toEqual(savedBefore);
    await page.reload();
    await expect(notRespondingBanner(page)).toBeVisible();
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    expect(await answerTo(page, "/api/v1/me")).toMatchObject({
      savedAnswer: "server",
    });
    expect(await savedApiAnswersInFull(page)).toEqual(savedBefore);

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
    const suffix = randomBytes(4).toString("hex");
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
    await signInWithTheWorker(page, first.credentials);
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

    await page.evaluate(
      `fetch(${JSON.stringify(loginRoute.path)}, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: ${JSON.stringify(JSON.stringify(second.credentials))},
      })`,
    );
    expect(
      await page.evaluate<HeldAnswer[]>(`Promise.all([
        ${answerOf(mePath, {})},
        ${answerOf(projectsPath, {})},
      ])`),
    ).toMatchObject([
      { status: 200, savedAnswer: null, body: { id: second.user.id } },
      { status: 200, savedAnswer: null },
    ]);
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
    const title = `Dry the boots ${randomBytes(4).toString("hex")}`;
    const reader = await readerHolding(title);
    await signInWithTheWorker(page, reader.credentials);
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
