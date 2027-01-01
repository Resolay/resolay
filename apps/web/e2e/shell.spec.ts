import {
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { admin, serverUrl, uniqueSuffix, workspaceName } from "./instance.ts";
import { expectEllipsis, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { clickAfterSessionEnds, signIn, signInElsewhere } from "./sign-in.ts";
import { expect, type Page, type Request, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

function suffix() {
  return uniqueSuffix().toUpperCase();
}

test("the sidebar lists personal and workspace links and the teams the person has joined, leaves out a team they have not joined, and reaches each page", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const hidden = await api.request(createProjectRoute, {
    body: { key: `H${suffix()}`, name: `Hidden ${suffix()}` },
  });
  await signIn(page, reader.credentials);

  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav).toMatchAriaSnapshot(`
    - navigation "Main":
      - link "Inbox"
      - link "My tasks"
      - heading "Workspace"
      - link "Projects"
      - link "Agents"
      - link "Activity"
      - button "Teams" [expanded]
      - list:
        - listitem:
          - link "${project.name}"
          - button "${project.name} pages"
          - button "${project.name} actions"
      - link "Browse teams"
      - link "Settings"
  `);
  await expect(nav.getByRole("link", { name: hidden.name })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "My tasks" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  await nav.getByRole("link", { name: "Inbox" }).click();
  await expect(page).toHaveURL("/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Inbox" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  const projectLink = nav.getByRole("link", {
    name: project.name,
    exact: true,
  });
  await projectLink.click();
  await expect(page).toHaveURL(`/teams/${project.key}`);
  await expect(
    page.getByRole("heading", { name: project.name, level: 1 }),
  ).toBeVisible();
  await expect(projectLink).toHaveAttribute("aria-current", "page");
  await nav.getByRole("button", { name: "Teams" }).click();
  await expect(nav.getByRole("button", { name: "Teams" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(projectLink).toBeHidden();

  await nav.getByRole("link", { name: "My tasks" }).click();
  await expect(page).toHaveURL("/my-tasks/assigned");

  const menu = await openWorkspaceMenu(page);
  await expect(menu.getByText("Resolay", { exact: true })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  await expect(page).toHaveURL("/settings/account/preferences");
  await expect(
    page.getByRole("heading", { name: "Preferences", exact: true }),
  ).toBeVisible();
});

test("long team names end in an ellipsis in the sidebar and in the settings menu, and neither scrolls sideways", async ({
  page,
}) => {
  const { api } = await workspace();
  const name = "東京本社製品開発部門横断品質改善推進担当者連絡会";
  const team = await api.request(createProjectRoute, {
    body: { key: `L${suffix()}`, name },
  });
  const reader = await newReader(api, team);
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
    body: { role: "admin" },
  });
  await signIn(page, reader.credentials);
  for (const [path, menu] of [
    ["/inbox", "Main"],
    ["/settings/account/notifications", "Settings"],
  ] as const) {
    await page.goto(path);
    const nav = page.getByRole("navigation", { name: menu });
    await expectEllipsis(nav.getByText(team.name, { exact: true }));
    expect(
      await nav.evaluate((element) =>
        [element, ...element.querySelectorAll("div")].every(
          (region) => region.scrollWidth <= region.clientWidth,
        ),
      ),
    ).toBe(true);
  }
});

test("/ replaces its history entry with /my-tasks/assigned, which lists the open tasks the person holds under My tasks with the Assigned tab", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const title = `Sort the mail ${suffix()}`;
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title, assigneeId: reader.user.id },
  });
  await signIn(page, reader.credentials);

  await page.goto("/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await page.goto("/");
  await expect(page).toHaveURL("/my-tasks/assigned");
  await expect(
    page.getByRole("heading", { name: "My tasks", level: 1 }),
  ).toBeVisible();
  const tabs = page.getByRole("navigation", { name: "My tasks" });
  await expect(tabs.getByRole("link")).toHaveText([
    "Assigned",
    "Created",
    "Subscribed",
    "Activity",
  ]);
  await expect(tabs.getByRole("link", { name: "Assigned" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const link = page.getByRole("link", { name: task.identifier });
  await expect(link).toContainText(title);

  await page.goBack();
  await expect(page).toHaveURL("/inbox");
});

test("below 768 pixels a drawer replaces the sidebar: focus stays inside it, Escape closes it and returns focus to its trigger, choosing a page closes it, and nothing scrolls sideways at 390 pixels", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, admin);
  const trigger = page.getByRole("button", { name: "Open navigation" });
  await expect(trigger).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeHidden();
  await expectNoHorizontalScroll(page);

  await trigger.click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByRole("navigation", { name: "Main" })).toBeVisible();
  for (let press = 0; press < 12; press++) {
    await page.keyboard.press("Tab");
    expect(
      await drawer.evaluate((element) =>
        element.contains(element.ownerDocument.activeElement),
      ),
    ).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await drawer.getByRole("link", { name: "Inbox" }).click();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL("/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(trigger).not.toBeFocused();
  await expectNoHorizontalScroll(page);

  await trigger.click();
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  await expect(page.getByRole("dialog", { name: workspaceName })).toBeHidden();
  await expect(page).toHaveURL("/settings/account/preferences");

  const settingsControl = page.getByRole("button", { name: "Settings" });
  const settingsDrawer = page.getByRole("dialog", { name: "Settings" });
  await expect(settingsDrawer).toBeVisible();
  await page.setViewportSize({ width: 768, height: 844 });
  await expect(settingsDrawer).toBeHidden();
  await expect(settingsControl).toBeHidden();
  await expect(
    page.getByRole("navigation", { name: "Settings" }),
  ).toBeVisible();
});

test("a direct task link opens the task after signing in, and Sign out in the workspace menu returns to the sign-in page", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const title = `Renew the lease ${suffix()}`;
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title },
  });

  await page.goto(`/tasks/${task.identifier}`);
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();

  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");
});

test("signing in with a return path that names another site opens the start page of this site", async ({
  page,
}) => {
  await page.goto("/sign-in?redirect=%2F%09%2Fother.example.test%2Fx");
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL("/my-tasks/assigned");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
});

test("signing out in one tab takes the other tab from its task to the sign-in page, and signing in as another person there opens the task again for that person", async ({
  page,
  context,
}) => {
  const { api, project } = await workspace();
  const first = await newReader(api, project);
  const second = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Paint the fence ${suffix()}` },
  });
  const taskPath = `/tasks/${task.identifier}`;
  await signIn(page, first.credentials);
  await page.goto(taskPath);
  await page.route(`**/api/v1${taskPath}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 500, body: "" })
      : route.fallback(),
  );
  const description = page.getByRole("region", { name: "Description" });
  await description.getByRole("textbox").click();
  await page.keyboard.type("Not saved yet.");
  await expect(description.getByRole("alert")).toBeVisible();

  const otherTab = await context.newPage();
  await otherTab.goto("/");
  const menu = await openWorkspaceMenu(otherTab);
  const writes: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() !== "GET" &&
      /\/api\/v1\/tasks\/(?!.*\/notifications\/read$)/.test(request.url())
    )
      writes.push(`${request.method()} ${request.url()}`);
  });
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(otherTab).toHaveURL("/sign-in");
  await expect(page).toHaveURL(
    ({ pathname, searchParams }) =>
      pathname === "/sign-in" && searchParams.get("redirect") === taskPath,
  );

  await signIn(otherTab, second.credentials);
  await expect(page).toHaveURL(taskPath);
  await expect(description).toBeVisible();
  await expect(description).not.toContainText("Not saved yet.");
  expect(writes).toEqual([]);
  await expect(await openWorkspaceMenu(page)).toContainText(
    second.credentials.email,
  );
});

async function twoPeopleAndATaskOfTheSecond() {
  const { api, project } = await workspace();
  const first = await newReader(api, project);
  const second = await newReader(api, project);
  const title = `Mend the gate ${suffix()}`;
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title, assigneeId: second.user.id },
  });
  const savedDescription = async () =>
    (await api.request(getTaskRoute, { params: { ref: task.identifier } }))
      .description;
  return {
    first,
    second,
    title,
    savedDescription,
    path: `/tasks/${task.identifier}`,
  };
}

function questionsBeforeLeaving(page: Page): string[] {
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  return asked;
}

async function signOut(page: Page) {
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(({ pathname }) => pathname === "/sign-in");
}

async function loseTheSession(page: Page) {
  await clickAfterSessionEnds(page.getByRole("link", { name: "Inbox" }));
  await expect(
    page.getByRole("dialog", { name: "Sign in again" }),
  ).toBeVisible();
}

async function signInOnThePage(page: Page, { credentials }: Reader) {
  await page.getByLabel("Email").fill(credentials.email);
  await page.getByLabel("Password").fill(credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function signInElsewhereAndGoBack(page: Page, { credentials }: Reader) {
  await signInElsewhere(page, credentials);
  await page.goBack();
}

async function signInElsewhereAndFocus(page: Page, { credentials }: Reader) {
  await signInElsewhere(page, credentials);
  await page.evaluate('window.dispatchEvent(new Event("focus"))');
}

for (const [how, leave, arrive] of [
  [
    "signs out, the next person to sign in on that page",
    signOut,
    signInOnThePage,
  ],
  [
    "loses the session, the next person to sign in on that page",
    loseTheSession,
    signInOnThePage,
  ],
  [
    "signs out, the next person, who signed in elsewhere and goes back,",
    signOut,
    signInElsewhereAndGoBack,
  ],
  [
    "loses the session, the next person, who signed in elsewhere and focuses the page,",
    loseTheSession,
    signInElsewhereAndFocus,
  ],
] as const) {
  test(`after a person with a description that could not be saved ${how} opens the task without that text, and none of it is saved`, async ({
    page,
  }) => {
    const { first, second, title, savedDescription, path } =
      await twoPeopleAndATaskOfTheSecond();
    await signIn(page, first.credentials);
    await page.goto(path);
    await page.route(`**/api/v1${path}`, (route) =>
      route.request().method() === "PATCH"
        ? route.fulfill({ status: 500, body: "" })
        : route.fallback(),
    );
    const description = page.getByRole("region", { name: "Description" });
    await description.getByRole("textbox").click();
    await page.keyboard.type("Not saved yet.");
    await expect(description.getByRole("alert")).toBeVisible();

    const asked = questionsBeforeLeaving(page);
    await leave(page);
    await page.unroute(`**/api/v1${path}`);
    await arrive(page, second);
    await page.getByRole("link", { name: "My tasks" }).click();
    const writes: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() !== "GET" &&
        /\/tasks\/(?!.*\/notifications\/read$)/.test(request.url())
      )
        writes.push(`${request.method()} ${request.url()}`);
    });
    await page.getByRole("link", { name: title }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await description.getByRole("textbox").click();
    await page.getByRole("textbox", { name: "Comment" }).click();

    await expect(description).not.toContainText("Not saved yet.");
    await expect(await openWorkspaceMenu(page)).toContainText(
      second.credentials.email,
    );
    expect(writes).toEqual([]);
    expect(asked).toEqual([]);
    expect(await savedDescription()).toBe("");
  });
}

test.describe("with live task and session reads", () => {
  test.use({ serviceWorkers: "block" });

  test("a description typed on a page that shows one person after another person signed in elsewhere is not saved, and the page loads again for that person", async ({
    page,
    browser,
  }) => {
    const { first, second, title, savedDescription, path } =
      await twoPeopleAndATaskOfTheSecond();
    await signIn(page, first.credentials);
    const visited = page.waitForResponse(/\/notifications\/read$/);
    await page.goto(path);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await visited;
    const checkSession = Promise.withResolvers<void>();
    await page.route("**/api/v1/me", async (route) => {
      await checkSession.promise;
      await route.fallback();
    });
    const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
    try {
      await signInElsewhere(await elsewhere.newPage(), second.credentials);
      await page.context().addCookies(await elsewhere.cookies());
    } finally {
      await elsewhere.close();
    }

    const asked = questionsBeforeLeaving(page);
    const loadedAgain = page.waitForEvent("load");
    const description = page.getByRole("region", { name: "Description" });
    await description.getByRole("textbox").click();
    const refused = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/v1${path}` &&
        response.request().method() === "PATCH" &&
        response.status() === 409,
    );
    await page.keyboard.type("Typed by the first person.");
    await refused;
    checkSession.resolve();
    await loadedAgain;

    await expect(page).toHaveURL(path);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(description).not.toContainText("Typed by the first person.");
    await expect(await openWorkspaceMenu(page)).toContainText(
      second.credentials.email,
    );
    expect(asked).toEqual([]);
    expect(await savedDescription()).toBe("");
  });
});

for (const refresh of [false, true]) {
  test(
    refresh
      ? "Sign out after the workspace reloads for the person who signed in elsewhere"
      : "Sign out on a page that shows one person after another person signed in elsewhere signs the browser out",
    async ({ page }) => {
      const { first, second } = await twoPeopleAndATaskOfTheSecond();
      await page.clock.install();
      await stopFollowingChanges(page);
      const pending = new Set<Request>();
      page.on("request", (request) => {
        if (request.headers()["resolay-expected-user"] === first.user.id)
          pending.add(request);
      });
      const finished = (request: Request) => pending.delete(request);
      page.on("requestfinished", finished);
      page.on("requestfailed", finished);
      await signIn(page, first.credentials);
      const menu = await openWorkspaceMenu(page);
      await expect(menu).toContainText(first.credentials.email);
      await expect.poll(() => pending.size).toBe(0);
      const checking = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.context().route("**/api/v1/me", async (route) => {
        if (!route.request().headers()["resolay-expected-user"]) {
          checking.resolve();
          await release.promise;
        }
        await route.fallback();
      });
      try {
        await signInElsewhere(page, second.credentials);
        await page.clock.fastForward(30_000);
        await checking.promise;
        await expect(menu).toContainText(first.credentials.email);
        if (refresh) {
          const replaced = page.waitForEvent("domcontentloaded");
          release.resolve();
          await replaced;
          await expect(menu).toHaveCount(0);
          await expect(await openWorkspaceMenu(page)).toContainText(
            second.credentials.email,
          );
        }
        await menu
          .getByRole("menuitem", { name: "Sign out", exact: true })
          .click();
        await expect(page).toHaveURL("/sign-in");
      } finally {
        release.resolve();
      }
      await expect(
        page.getByRole("heading", { name: /^Sign in to / }),
      ).toBeVisible();
      expect(
        await page.evaluate(
          'fetch("/api/v1/me").then((answer) => answer.status)',
        ),
      ).toBe(401);
    },
  );
}

test("a description typed just before signing out is saved", async ({
  page,
}) => {
  const { second, title, savedDescription, path } =
    await twoPeopleAndATaskOfTheSecond();
  await signIn(page, second.credentials);
  await page.goto(path);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await page.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.type("Saved on the way out.");
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");
  await expect.poll(savedDescription).toBe("Saved on the way out.");
});
