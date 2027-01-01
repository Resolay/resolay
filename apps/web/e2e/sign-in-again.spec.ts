import {
  createTaskRoute,
  instanceRoute,
  listTasksRoute,
  meRoute,
} from "@resolay/schema";
import {
  type FakeOidcProvider,
  startFakeOidcProvider,
} from "../../server/test/fake-oidc-provider.ts";
import { answered, watchReads } from "./api.ts";
import { turnOnTwoFactor } from "./authenticator.ts";
import { withEnabledProvider } from "./enabled-provider.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import {
  clickAfterSessionEnds,
  failTenSignInsElsewhere,
  refuseTheCodeStep,
  signIn,
  signInElsewhere,
  waitAfterFailedSignIns,
} from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

test.use(unrecorded);

const typed = "Typed before the session ended.";

let idp: FakeOidcProvider;
test.beforeAll(async () => {
  idp = await startFakeOidcProvider("resolay");
});
test.afterAll(() => idp.close());

async function readerWithATask() {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const title = `Oil the hinge ${uniqueSuffix()}`;
  const { task } = await reader.api.request(createTaskRoute, {
    body: { projectId: project.id, title },
  });
  return { api, project, reader, title, path: `/tasks/${task.identifier}` };
}

const question = (page: Page) =>
  page.getByRole("dialog", { name: "Sign in again" });

const comment = (page: Page) =>
  page.getByRole("textbox", { name: "Comment", exact: true });

async function openAndType(page: Page, path: string) {
  await page.goto(path);
  await comment(page).click();
  await page.keyboard.type(typed);
}

let minutesAhead = 0;

async function readAgain(page: Page) {
  minutesAhead += 2;
  await page.clock.setFixedTime(Date.now() + minutesAhead * 60_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
}

const comeBackTo = (
  page: Page,
  event: "focus" | "visibilitychange" = "focus",
) => page.evaluate(`window.dispatchEvent(new Event("${event}"))`);

async function enterPassword(page: Page, { credentials }: Reader) {
  await question(page).getByLabel("Email").fill(credentials.email);
  await question(page).getByLabel("Password").fill(credentials.password);
  await question(page).getByRole("button", { name: "Sign in" }).click();
}

function loadsOf(page: Page): string[] {
  const loads: string[] = [];
  page.on("load", () => loads.push(page.url()));
  return loads;
}

test("a page whose session ended asks the same person to sign in with a password, keeps the typed comment, the focus and an open menu, and reads again", async ({
  page,
}) => {
  const { reader, path } = await readerWithATask();
  await signIn(page, reader.credentials);
  const detail = `/api/v1${path}?include=graph%2CpullRequests`;
  const reads = watchReads(page, (request) => request.url().endsWith(detail));
  const initial = reads.next();
  const releasePoll = Promise.withResolvers<void>();
  let poll: Promise<Awaited<typeof initial> | null> | undefined;
  await page.route(/\/api\/v1\/events\?.*changesOnly=true/, async (route) => {
    if (!poll && route.request().headers().referer?.endsWith(path)) {
      poll = route.request().response();
      await releasePoll.promise;
    }
    await route.fallback();
  });
  const background = initial.then(() => reads.next());
  try {
    await openAndType(page, path);
    expect((await initial).status()).toBe(200);
    await reads.settled(initial);
  } finally {
    releasePoll.resolve();
  }
  await reads.settled(background);
  expect((await poll)?.status()).toBe(200);
  expect((await background).status()).toBe(200);
  const loads = loadsOf(page);

  await page.context().clearCookies();
  const refused = reads.next();
  await readAgain(page);
  expect((await refused).status()).toBe(401);
  await expect(question(page).getByLabel("Email")).toHaveValue(
    reader.credentials.email,
  );
  await expect(question(page).getByLabel("Password")).toBeFocused();
  await expect(question(page)).toHaveAccessibleDescription(
    "Your session ended. This page keeps what you typed and goes on when you sign in as the same person.",
  );
  await page.keyboard.press("Escape");
  await expect(question(page)).toBeVisible();
  const signedIn = answered(page, "POST", /^\/api\/v1\/auth\/login$/);
  const readAfterwards = reads.next();
  await enterPassword(page, reader);
  expect((await signedIn).status()).toBe(200);
  const login = (await signedIn).request().timing();
  const reread = await readAfterwards;
  expect(reread.request().timing().startTime).toBeGreaterThanOrEqual(
    login.startTime + login.responseStart,
  );
  expect(reread.status()).toBe(200);
  expect(await reread.headerValue("resolay-saved-answer")).toBeNull();
  await expect(question(page)).toHaveCount(0);
  await expect(comment(page)).toHaveText(typed);
  await expect(comment(page)).toBeFocused();

  const menu = await openWorkspaceMenu(page);
  await page.context().clearCookies();
  await readAgain(page);
  await enterPassword(page, reader);
  await expect(question(page)).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(comment(page)).toHaveText(typed);
  await expect(page).toHaveURL(path);
  expect(loads).toEqual([]);
});

test("after ten failed sign-ins from elsewhere for the person's email, the question says how many minutes to wait", async ({
  page,
}) => {
  const { reader, path } = await readerWithATask();
  await signIn(page, reader.credentials);
  await openAndType(page, path);
  await failTenSignInsElsewhere(reader.credentials.email);

  await page.context().clearCookies();
  await readAgain(page);
  await enterPassword(page, reader);
  await expect(question(page).getByRole("alert")).toHaveText(
    waitAfterFailedSignIns,
  );
});

test("a code that is refused in the question after ten failed sign-ins from elsewhere shows the link of the identity provider with the minutes to wait", async ({
  page,
}) => {
  const { reader, path } = await readerWithATask();
  await withEnabledProvider(async ({ displayName }) => {
    await signIn(page, reader.credentials);
    await openAndType(page, path);
    await turnOnTwoFactor(reader);

    await page.context().clearCookies();
    await readAgain(page);
    await enterPassword(page, reader);
    await refuseTheCodeStep(
      question(page),
      reader.credentials.email,
      displayName,
    );
  });
});

const line = (tab: Page) =>
  tab.getByRole("status").filter({ hasText: /^You will be signed out on / });

const signInNow = (tab: Page) =>
  tab.getByRole("button", { name: "Sign in again now" });

async function endSessionsInTwoDays(
  page: Page,
  applies: () => boolean | Promise<boolean> = () => true,
) {
  const inTwoDays = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  await page.context().route(`**${meRoute.path}`, async (route) => {
    const response = await fetchFromItsOwnAddress(route, page.context());
    const me = await response.json();
    await route.fulfill({
      response,
      json: (await applies())
        ? { ...me, session: { endsAt: inTwoDays.toISOString() } }
        : me,
    });
  });
  return inTwoDays;
}

test("focus returns to the page heading when the session banner and its dialog disappear together", async ({
  page,
}) => {
  const { reader, path } = await readerWithATask();
  await signIn(page, reader.credentials);
  const read = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let extendSession = false;
  await endSessionsInTwoDays(page, async () => {
    if (!extendSession) return true;
    read.resolve();
    await release.promise;
    return false;
  });
  await openAndType(page, path);
  await expect(line(page)).toBeVisible();

  extendSession = true;
  try {
    await readAgain(page);
    await read.promise;
    await signInNow(page).press("Enter");
    await expect(question(page).getByLabel("Password")).toBeFocused();
  } finally {
    release.resolve();
  }
  await expect(line(page)).toHaveCount(0);
  await expect(question(page)).toHaveCount(0);
  await expect(page.locator("main h1")).toBeFocused();
  await expect(comment(page)).toHaveText(typed);
});

test("from three days before the end of a session a line names the day and time, its question can be closed and closes after a sign-in while the line stays, and a sign-in that moves the end keeps the typed comment, takes the line from this tab and the person's other tab, and puts the focus on the page's heading", async ({
  page,
}) => {
  const { reader, path } = await readerWithATask();
  await signIn(page, reader.credentials);
  const otherTab = await page.context().newPage();
  await openAndType(page, path);
  await otherTab.goto(path);
  const loads = [page, otherTab].map(loadsOf);

  let endsSoon = true;
  const inTwoDays = await endSessionsInTwoDays(page, () => endsSoon);
  for (const tab of [page, otherTab]) {
    await readAgain(tab);
    await expect(line(tab)).toContainText(
      new Intl.DateTimeFormat("en-US", { dateStyle: "medium" }).format(
        inTwoDays,
      ),
    );
    await expect(line(tab)).toContainText(/\d{1,2}:\d{2}/);
  }

  await signInNow(page).click();
  await expect(question(page)).toHaveAccessibleDescription(
    "This page keeps what you typed and goes on when you sign in as the same person.",
  );
  await page.keyboard.press("Escape");
  await expect(question(page)).toHaveCount(0);
  await expect(line(page)).toBeVisible();

  await signInNow(page).click();
  await enterPassword(page, reader);
  await expect(question(page)).toHaveCount(0);
  await expect(line(page)).toBeVisible();
  await expect(signInNow(page)).toBeFocused();

  await signInNow(page).click();
  await expect(question(page)).toBeVisible();
  endsSoon = false;
  await enterPassword(page, reader);
  for (const tab of [page, otherTab]) {
    await expect(line(tab)).toHaveCount(0);
    await expect(question(tab)).toHaveCount(0);
  }
  await expect(page.locator("main h1")).toBeFocused();
  await expect(comment(page)).toHaveText(typed);
  expect(loads).toEqual([[], []]);
});

test("the line offers no sign-in while there is no way to sign in", async ({
  page,
}) => {
  const { reader, path } = await readerWithATask();
  await signIn(page, reader.credentials);
  const json = await reader.api.request(instanceRoute);
  await page.context().route(`**${instanceRoute.path}`, (route) =>
    route.fulfill({
      json: { ...json, passwordSignIn: false, ssoProviders: [] },
    }),
  );
  await endSessionsInTwoDays(page);

  await page.goto(path);

  await expect(line(page)).toBeVisible();
  await expect(signInNow(page)).toHaveCount(0);
});

test("a new task that is refused because the session ended is not sent again by itself, and its draft can be created after the new sign-in", async ({
  page,
}) => {
  const { reader, project } = await readerWithATask();
  const title = `Paint the fence ${uniqueSuffix()}`;
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}`);
  await page.getByRole("button", { name: "New task", exact: true }).click();
  const composer = page.getByRole("dialog", { name: "New task" });
  await composer.getByRole("textbox", { name: "Title" }).fill(title);
  const answers: number[] = [];
  page.on("response", (response) => {
    if (
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === createTaskRoute.path
    )
      answers.push(response.status());
  });

  const create = composer.getByRole("button", { name: "Create task" });
  await clickAfterSessionEnds(create);
  const readAfterwards = answered(page, "GET", /^\/api\/v1\/tasks$/);
  await enterPassword(page, reader);
  await expect(question(page)).toHaveCount(0);
  await expect(composer.getByRole("textbox", { name: "Title" })).toHaveValue(
    title,
  );
  await readAgain(page);
  await readAfterwards;
  expect(answers).toEqual([401]);
  const found = { query: { project: project.key, q: title } };
  expect(await reader.api.requestAll(listTasksRoute, found)).toEqual([]);

  await create.click();
  await expect(composer).toHaveCount(0);
  expect(answers).toEqual([401, 201]);
  expect(await reader.api.requestAll(listTasksRoute, found)).toHaveLength(1);
});

test("a provider opens in a new tab, and the page and the person's other tab go on with their text when the page is shown again, and not before the person has signed in", async ({
  page,
}) => {
  const { reader, path } = await readerWithATask();
  await withEnabledProvider(async ({ displayName }) => {
    idp.signInAs({
      sub: reader.user.id,
      email: reader.credentials.email,
      email_verified: true,
    });
    await signIn(page, reader.credentials);
    await page.goto("/settings/account/security");
    await page.getByRole("button", { name: `Link ${displayName}` }).click();
    await expect(page.getByText(`Linked ${displayName}.`)).toBeVisible();
    const otherTab = await page.context().newPage();
    await openAndType(page, path);
    await openAndType(otherTab, path);
    const loads = [page, otherTab].map(loadsOf);

    await page.context().clearCookies();
    await readAgain(otherTab);
    await expect(question(otherTab)).toBeVisible();
    await readAgain(page);
    const provider = question(page).getByRole("link", {
      name: `Continue with ${displayName}`,
    });
    await expect(provider).toBeVisible();
    await expect(question(page)).toHaveAccessibleDescription(
      /Single sign-on opens in a new tab/,
    );
    const refused = answered(page, "GET", /^\/api\/v1\/me$/);
    await comeBackTo(page);
    expect((await refused).status()).toBe(401);
    await expect(question(page)).toBeVisible();

    const opened = page.waitForEvent("popup");
    await provider.click();
    const providerTab = await opened;
    await expect(
      providerTab.getByRole("heading", { name: "My tasks" }),
    ).toBeVisible();
    await comeBackTo(page, "visibilitychange");
    for (const tab of [page, otherTab]) {
      await expect(question(tab)).toHaveCount(0);
      await expect(comment(tab)).toHaveText(typed);
    }
    expect(loads).toEqual([[], []]);
  }, idp);
});

test("a new sign-in closes the question in the person's other tab, which keeps its text without loading again and still starts over when another person signs in", async ({
  page,
}) => {
  const { api, project, reader, path } = await readerWithATask();
  const next = await newReader(api, project);
  await signIn(page, reader.credentials);
  const otherTab = await page.context().newPage();
  await openAndType(page, path);
  await openAndType(otherTab, path);
  const loads = [page, otherTab].map(loadsOf);

  await page.context().clearCookies();
  await readAgain(otherTab);
  await expect(question(otherTab)).toBeVisible();
  await readAgain(page);
  await enterPassword(page, reader);
  for (const tab of [page, otherTab]) {
    await expect(question(tab)).toHaveCount(0);
    await expect(comment(tab)).toHaveText(typed);
  }
  expect(loads).toEqual([[], []]);

  await page.context().clearCookies();
  await readAgain(page);
  const loadedAgain = otherTab.waitForEvent("load");
  await enterPassword(page, next);
  await loadedAgain;
  for (const tab of [page, otherTab]) {
    await expect(comment(tab)).toBeVisible();
    await expect(comment(tab)).toHaveText("");
    await expect(await openWorkspaceMenu(tab)).toContainText(
      next.credentials.email,
    );
  }
});

test("a page that asks for a new sign-in starts over without its text, in memory or in storage, when another person signed in", async ({
  page,
}) => {
  const { api, project, reader, path } = await readerWithATask();
  const next = await newReader(api, project);
  await signIn(page, reader.credentials);
  await openAndType(page, path);
  await page.context().clearCookies();
  await readAgain(page);
  await expect(question(page)).toBeVisible();
  const stored = () =>
    page.evaluate(
      "JSON.stringify([{ ...localStorage }, { ...sessionStorage }])",
    );

  await signInElsewhere(page, next.credentials);
  const loadedAgain = page.waitForEvent("load");
  await comeBackTo(page);
  await loadedAgain;
  await expect(page).toHaveURL(path);
  await expect(comment(page)).toHaveText("");
  await expect(question(page)).toHaveCount(0);
  expect(await stored()).not.toContain(typed);
  await expect(await openWorkspaceMenu(page)).toContainText(
    next.credentials.email,
  );
});

test("a link address that is not applied yet stays in its field with the focus", async ({
  page,
}) => {
  const { reader, path } = await readerWithATask();
  await signIn(page, reader.credentials);
  await openAndType(page, path);
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("ControlOrMeta+K");
  const link = page.getByLabel("Link", { exact: true });
  await link.fill("example.test/typed");

  await page.context().clearCookies();
  await readAgain(page);
  await enterPassword(page, reader);
  await expect(question(page)).toHaveCount(0);
  await expect(link).toHaveValue("example.test/typed");
  await expect(link).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    comment(page).getByRole("link", { name: typed }),
  ).toHaveAttribute("href", "https://example.test/typed");
});

test("when there is no way to sign in, the question reads the ways again on request", async ({
  page,
}) => {
  const { reader, path } = await readerWithATask();
  await signIn(page, reader.credentials);
  const json = await reader.api.request(instanceRoute);
  const instance = `**${instanceRoute.path}`;
  const tryAgain = question(page).getByRole("button", { name: "Try again" });
  await page.context().route(instance, (route) =>
    route.fulfill({
      json: { ...json, passwordSignIn: false, ssoProviders: [] },
    }),
  );
  await openAndType(page, path);
  await page.context().clearCookies();
  await readAgain(page);
  await expect(tryAgain).toBeVisible();
  await expect(question(page)).toHaveAccessibleDescription(
    "Your session ended. This page keeps what you typed and goes on when you sign in as the same person.",
  );

  await page.context().unroute(instance);
  await tryAgain.click();
  await enterPassword(page, reader);
  await expect(question(page)).toHaveCount(0);
  await expect(comment(page)).toHaveText(typed);
});
