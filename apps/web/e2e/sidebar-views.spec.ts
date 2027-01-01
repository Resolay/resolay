import AxeBuilder from "@axe-core/playwright";
import {
  createFavoriteRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createTeamRoute,
  createViewRoute,
  type Project,
  removeProjectMemberRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import { signedInApi } from "./api.ts";
import { uniqueSuffix, workspaceName } from "./instance.ts";
import { boxesOf, expectEllipsis, expectNoHorizontalScroll } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, workspace } from "./people.ts";
import { openSignedIn, openWithoutChanges, signIn } from "./sign-in.ts";
import { teamCleanup } from "./team-cleanup.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

function suffix() {
  return uniqueSuffix().toUpperCase();
}

function teamActionsOf(container: Page | Locator, teamName: string) {
  return container
    .getByRole("navigation", { name: "Main" })
    .getByRole("button", { name: `${teamName} actions`, exact: true });
}

const makePrivateAfterTest = teamCleanup();

function teamPagesOf(page: Page, name: string) {
  const nav = page.getByRole("navigation", { name: "Main" });
  const list = nav.getByRole("list", { name, exact: true });
  return {
    nav,
    toggle: nav.getByRole("button", { name: `${name} pages`, exact: true }),
    projects: list.getByRole("link", { name: "Projects", exact: true }),
    views: list.getByRole("link", { name: "Views", exact: true }),
    current: nav.locator('[aria-current="page"]').filter({ visible: true }),
  };
}

async function chooseViews(trigger: Locator) {
  await trigger.click();
  await trigger
    .page()
    .getByRole("menuitem", { name: "Views", exact: true })
    .click();
}

test("a person without any team sees no team actions in the sidebar or drawer, opens the first settings page at /settings, and skips to main on the first Tab", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = suffix().toLowerCase();
  const credentials = {
    email: `solo-${tag}@example.test`,
    password: passphrases.reader,
  };
  await joinByInvite(api, {
    ...credentials,
    handle: `solo-${tag}`,
    displayName: `Solo ${tag}`,
    role: "member",
  });
  await signIn(page, credentials);

  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByText("No teams yet")).toBeVisible();
  await expect(nav.getByRole("button", { name: / actions$/ })).toHaveCount(0);

  const skip = page.getByRole("link", { name: "Skip to main content" });
  await page.mouse.move(12, 12);
  expect(
    await skip.evaluate((el) => el.getBoundingClientRect().width <= 1),
  ).toBe(true);
  await page.keyboard.press("Tab");
  await expect(skip).toBeFocused();
  expect(
    await skip.evaluate((el) => el.getBoundingClientRect().width > 24),
  ).toBe(true);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  await expect(page).toHaveURL("/my-tasks/assigned");

  await page.goto("/settings");
  await expect(page).toHaveURL("/settings/account/preferences");
  await expect(
    page.getByRole("heading", { name: "Preferences", level: 1, exact: true }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Back to app" }).click();
  await expect(page).toHaveURL("/my-tasks/assigned");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.getByRole("dialog", { name: workspaceName });
  await expect(drawer.getByText("No teams yet")).toBeVisible();
  await expect(drawer.getByRole("button", { name: / actions$/ })).toHaveCount(
    0,
  );
});

test("ten teams keep the sidebar short and in order, open a team's saved views through its actions on desktop and at 390 px, and preserve the keyboard walk", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { api } = await workspace();
  const teams: Project[] = [];
  for (let index = 1; index <= 10; index++) {
    const key = `T${index}${suffix().slice(0, 4)}`;
    teams.push(
      await api.request(createProjectRoute, {
        body: { key, name: `Crew ${String(index).padStart(2, "0")} ${key}` },
      }),
    );
  }
  const first = teams[0];
  const tenth = teams[9];
  if (!first || !tenth) throw new Error("Ten teams exist");
  const reader = await newReader(api, first);
  for (const team of teams.slice(1)) {
    await api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: reader.user.id },
      body: { role: "member" },
    });
  }
  await reader.api.request(createViewRoute, {
    body: { teamId: tenth.id, name: "Tenth triage", shared: true },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: first.id, title: `Inspect ${suffix()}` },
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  await openSignedIn(page, reader.api, "/inbox");
  const nav = page.getByRole("navigation", { name: "Main" });
  const teamActions = nav.getByRole("button", { name: / actions$/ });
  await expect(teamActions).toHaveCount(10);
  for (const [index, team] of teams.entries()) {
    await expect(teamActions.nth(index)).toHaveAccessibleName(
      `${team.name} actions`,
    );
  }

  const listHeight = await nav
    .getByRole("list")
    .first()
    .evaluate((list) => list.getBoundingClientRect().height);
  expect(listHeight).toBeLessThan(360);
  await expect(nav.getByRole("link", { name: "Browse teams" })).toBeInViewport({
    ratio: 1,
  });

  await nav.getByRole("link", { name: first.name, exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(teamPagesOf(page, first.name).toggle).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(teamActionsOf(page, first.name)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    nav.getByRole("link", { name: teams[1]?.name ?? "", exact: true }),
  ).toBeFocused();

  await teamActionsOf(page, tenth.name).focus();
  await page.keyboard.press("Tab");
  await expect(nav.getByRole("link", { name: "Browse teams" })).toBeFocused();

  await chooseViews(teamActionsOf(page, tenth.name));
  await expect(page).toHaveURL(`/teams/${tenth.key}/views`);
  await expect(page.getByRole("link", { name: "Tenth triage" })).toBeVisible();
  await expect(teamPagesOf(page, tenth.name).views).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(teamActionsOf(page, tenth.name)).not.toHaveAttribute(
    "aria-current",
  );
  await expect(
    nav.getByRole("link", { name: tenth.name, exact: true }),
  ).not.toHaveAttribute("aria-current");

  await page.goto("/settings");
  await page.getByRole("link", { name: "Back to app" }).click();
  await chooseViews(teamActionsOf(page, first.name));
  await expect(page).toHaveURL(`/teams/${first.key}/views`);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/tasks/${task.identifier}`);
  await expect(page.getByRole("heading", { name: task.title })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.getByRole("dialog", { name: workspaceName });
  await expect(drawer).toBeVisible();
  await chooseViews(teamActionsOf(drawer, tenth.name));
  await expect(drawer).toHaveCount(0);
  await expect(page).toHaveURL(`/teams/${tenth.key}/views`);
  await expect(page.getByRole("link", { name: "Tenth triage" })).toBeVisible();
  await expectNoHorizontalScroll(page);
});

for (const width of [1280, 390]) {
  test(`at ${width}px a team unfolds to its Projects and Views, each is the only current page, and folding keeps one visible mark`, async ({
    page,
  }) => {
    const { api } = await workspace();
    const createTeam = (letter: string) => {
      const key = `${letter}${suffix()}`;
      return api.request(createProjectRoute, {
        body: { key, name: `Harbor ${key}` },
      });
    };
    const team = await createTeam("N");
    const other = await createTeam("O");
    const reader = await newReader(api, team);
    await api.request(setProjectMemberRoute, {
      params: { key: other.key, actorId: reader.user.id },
      body: { role: "member" },
    });
    const shared = { name: `Shared pier ${team.key}`, teamIds: [team.id] };
    const elsewhere = { name: `Other pier ${other.key}`, teamIds: [] };
    for (const body of [shared, elsewhere]) {
      await api.request(createOutcomeRoute, {
        body: { ...body, leadTeamId: other.id },
      });
    }
    await reader.api.request(createViewRoute, {
      body: { teamId: team.id, name: "Low tide", shared: true },
    });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await openSignedIn(page, reader.api, "/inbox");
    const main = page.getByRole("main");
    const drawer = page.getByRole("dialog", { name: workspaceName });
    const { nav, toggle, projects, views, current } = teamPagesOf(
      page,
      team.name,
    );
    const openNavigation = async () => {
      if (width === 390)
        await page.getByRole("button", { name: "Open navigation" }).click();
      await expect(toggle).toBeVisible();
    };
    const expectOnly = async (link: Locator) => {
      await expect(link).toHaveAttribute("aria-current", "page");
      await expect(link).not.toHaveCSS("content", "none", { pseudo: "before" });
      await expect(current).toHaveCount(1);
    };

    await openNavigation();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(projects).toHaveCount(0);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle).toBeFocused();
    await expect(views).toBeVisible();
    await projects.click();
    await expect(page).toHaveURL(`/projects?team=${team.key}`);
    await expect(drawer).toHaveCount(0);
    await expect(main.getByRole("link", { name: shared.name })).toBeVisible();
    await expect(main.getByRole("link", { name: elsewhere.name })).toHaveCount(
      0,
    );

    await openNavigation();
    await expectOnly(projects);
    await toggle.click();
    await expectOnly(toggle);
    await expect(toggle).toBeFocused();
    const teams = nav.getByRole("button", { name: "Teams", exact: true });
    await teams.click();
    await expectOnly(teams);
    await expect(teams).toBeFocused();
    await teams.click();
    await expectOnly(toggle);
    await toggle.click();
    await expectOnly(projects);
    await teams.click();
    await expectOnly(teams);
    await teams.click();
    await expectOnly(projects);
    await expect(projects).toHaveAttribute(
      "href",
      `/projects?team=${team.key}`,
    );
    await views.click();
    await expect(page).toHaveURL(`/teams/${team.key}/views`);
    await expect(drawer).toHaveCount(0);
    await main.getByRole("link", { name: "Low tide" }).click();
    await expect(
      page.getByRole("heading", { name: "Low tide", level: 1 }),
    ).toBeVisible();

    await openNavigation();
    await expectOnly(views);
    await toggle.click();
    await expectOnly(teamActionsOf(page, team.name));
    const allProjects = nav.getByRole("link", {
      name: "Projects",
      exact: true,
    });
    await allProjects.click();
    await expect(page).toHaveURL("/projects");
    await openNavigation();
    await expectOnly(allProjects);
  });
}

test("a public team under Exploring keeps its row and focus when its Projects open from the keyboard, and leaves the sidebar with its pages", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const visitor = await newReader(api, project);
  const key = `E${suffix()}`;
  const team = await api.request(createTeamRoute, {
    body: { key, name: `Meadow ${key}`, visibility: "public" },
  });
  makePrivateAfterTest(api, team.key);
  await openSignedIn(page, visitor.api, `/teams/${team.key}`);
  const { nav, toggle, projects, current } = teamPagesOf(page, team.name);
  const exploring = nav.getByRole("heading", { name: "Exploring" });
  await expect(exploring).toBeVisible();
  await projects.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/projects?team=${team.key}`);
  await expect(projects).toHaveAttribute("aria-current", "page");
  await expect(current).toHaveCount(1);
  await expect(projects).toBeFocused();
  await expect(exploring).toBeVisible();
  await nav.getByRole("link", { name: "Inbox" }).click();
  await expect(page).toHaveURL("/inbox");
  await expect(exploring).toHaveCount(0);
  await expect(toggle).toHaveCount(0);
});

test("a long team name truncates with an ellipsis while keeping its actions button whole and at least 24 px wide on desktop and at 390 px", async ({
  page,
}) => {
  const { api } = await workspace();
  const name = `東京本社製品開発部門横断品質改善推進担当者連絡会${suffix()}`;
  const team = await api.request(createProjectRoute, {
    body: { key: `L${suffix()}`, name },
  });
  const reader = await newReader(api, team);
  await openSignedIn(page, reader.api, "/inbox");

  const nav = page.getByRole("navigation", { name: "Main" });
  await expectEllipsis(nav.getByText(team.name, { exact: true }));
  const views = teamActionsOf(page, team.name);
  const box = await views.boundingBox();
  expect(box?.width ?? 0).toBeGreaterThanOrEqual(24);
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(24);
  expect(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await chooseViews(views);
  await expect(page).toHaveURL(`/teams/${team.key}/views`);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/activity");
  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.getByRole("dialog", { name: workspaceName });
  await expectEllipsis(drawer.getByText(team.name, { exact: true }));
  const drawerViews = teamActionsOf(drawer, team.name);
  const narrowBox = await drawerViews.boundingBox();
  expect(narrowBox?.width ?? 0).toBeGreaterThanOrEqual(24);
  expect(narrowBox?.height ?? 0).toBeGreaterThanOrEqual(24);
  await expectNoHorizontalScroll(page);
  await chooseViews(drawerViews);
  await expect(drawer).toHaveCount(0);
  await expect(page).toHaveURL(`/teams/${team.key}/views`);
});

test("a private team that the person has left disappears with its actions, and choosing Views from stale team actions after removal shows Not found and clears the team from the sidebar", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const owner = await newReader(api, project);
  const first = await owner.api.request(createTeamRoute, {
    body: {
      key: `P${suffix()}`,
      name: `Vault A ${suffix()}`,
      visibility: "private",
    },
  });
  const second = await owner.api.request(createTeamRoute, {
    body: {
      key: `Q${suffix()}`,
      name: `Vault B ${suffix()}`,
      visibility: "private",
    },
  });
  const tag = suffix().toLowerCase();
  const credentials = {
    email: `guest-${tag}@example.test`,
    password: passphrases.reader,
  };
  const user = await joinByInvite(api, {
    ...credentials,
    handle: `guest-${tag}`,
    displayName: `Guest ${tag}`,
    role: "member",
  });
  for (const team of [first, second]) {
    await owner.api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: user.id },
      body: { role: "member" },
    });
  }
  const guestApi = await signedInApi(credentials);
  await guestApi.request(createViewRoute, {
    body: { teamId: first.id, name: "Secret work", shared: true },
  });

  await guestApi.request(createFavoriteRoute, {
    body: { type: "team", id: first.id },
  });
  await openWithoutChanges(page, guestApi);
  const nav = page.getByRole("navigation", { name: "Main" });
  const favorites = nav.getByRole("list", { name: "Favorites" });
  await expect(favorites).toContainText(first.name);
  await chooseViews(teamActionsOf(page, first.name));
  await expect(page).toHaveURL(`/teams/${first.key}/views`);
  await expect(page.getByRole("link", { name: "Secret work" })).toBeVisible();
  const firstPages = teamPagesOf(page, first.name);
  await expect(firstPages.views).toHaveAttribute("aria-current", "page");

  await teamActionsOf(page, first.name).click();
  await page.getByRole("menuitem", { name: "Leave team…" }).click();
  const refreshing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    (url: URL) => url.pathname === "/api/v1/favorites",
    async (route) => {
      refreshing.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  await page
    .getByRole("dialog", { name: `Leave ${first.name}?` })
    .getByRole("button", { name: "Leave team" })
    .click();
  await expect(page).toHaveURL("/teams");
  await expect(
    page.getByRole("main").getByRole("heading", { name: "Teams", level: 1 }),
  ).toBeFocused();
  await expect(teamActionsOf(page, first.name)).toHaveCount(0);
  await expect(firstPages.toggle).toHaveCount(0);
  await expect(firstPages.views).toHaveCount(0);

  const secondActions = teamActionsOf(page, second.name);
  await refreshing.promise;
  await secondActions.focus();
  await expect(secondActions).toBeFocused();
  release.resolve();
  await expect(favorites).toHaveCount(0);
  await expect(
    nav.getByRole("link", { name: first.name, exact: true }),
  ).toHaveCount(0);
  await expect(secondActions).toBeFocused();
  await page.keyboard.press("Enter");
  const views = page.getByRole("menuitem", { name: "Views", exact: true });
  await moveFocusTo(page, "ArrowDown", views);
  await owner.api.request(removeProjectMemberRoute, {
    params: { key: second.key, actorId: user.id },
  });
  await expect(views).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/teams/${second.key}/views`);
  await expect(
    page.getByRole("heading", { name: "Not found", level: 1 }),
  ).toBeVisible();
  await expect(
    nav.getByRole("link", { name: second.name, exact: true }),
  ).toHaveCount(0);
  await expect(secondActions).toHaveCount(0);
});

for (const width of [1280, 390]) {
  test(`at ${width}px keyboard users reach account and team settings from a task even with 30 teams`, async ({
    page,
  }) => {
    test.slow();
    const { api, project } = await workspace();
    const owner = await newReader(api, project);
    const tag = suffix();
    const createTeam = (number: string) =>
      owner.api.request(createTeamRoute, {
        body: { key: `S${number}${tag}`, name: `Crew ${number} ${tag}` },
      });
    const team = await createTeam("01");
    let last = team;
    for (let index = 2; index <= 29; index++) {
      last = await createTeam(String(index).padStart(2, "0"));
    }
    const member = await newReader(api, project);
    await owner.api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: member.user.id },
      body: { role: "member" },
    });
    await owner.api.request(createFavoriteRoute, {
      body: { type: "team", id: team.id },
    });
    const { task } = await owner.api.request(createTaskRoute, {
      body: { projectId: team.id, title: "Review the launch checklist" },
    });
    const taskPath = `/tasks/${task.identifier}`;
    const release = Promise.withResolvers<void>();
    const favoritesPath = (url: URL) => url.pathname === "/api/v1/favorites";
    await page.route(favoritesPath, async (route) => {
      await release.promise;
      await route.fallback();
    });
    await page.setViewportSize({ width, height: 844 });
    const drawer = page.getByRole("dialog", { name: workspaceName });
    const nav = page.getByRole("navigation", { name: "Main" });
    const settings = nav.getByRole("link", { name: "Settings", exact: true });
    const projects = nav.getByRole("link", { name: "Projects", exact: true });
    const menu = page.getByRole("menu");
    const openNavigation = async () => {
      await expect(
        page.getByRole("heading", { name: task.title }),
      ).toBeVisible();
      if (width === 390) {
        await moveFocusTo(
          page,
          "Tab",
          page.getByRole("button", { name: "Open navigation" }),
        );
        await page.keyboard.press("Enter");
        await expect(drawer).toBeVisible();
      }
    };
    await openSignedIn(page, owner.api, taskPath);
    let positions: Awaited<ReturnType<typeof boxesOf>>;
    try {
      await openNavigation();
      await expect(settings).toBeInViewport({ ratio: 1 });
      positions = await boxesOf(settings, projects);
    } finally {
      release.resolve();
    }
    await expect(
      nav.getByRole("link", { name: last.name, exact: true }),
    ).toBeAttached();
    await expect(
      nav.getByRole("link", { name: last.name, exact: true }),
    ).not.toBeInViewport();
    await expect(
      nav.getByRole("button", {
        name: `${team.name} favorite actions`,
        exact: true,
      }),
    ).toBeVisible();
    await expect(settings).toBeInViewport({ ratio: 1 });
    expect(await boxesOf(settings, projects)).toEqual(positions);
    const labelStarts = await Promise.all(
      ["Inbox", "My tasks", "Views", "Projects", "Activity", "Settings"].map(
        (name) =>
          nav
            .getByRole("link", { name, exact: name !== "Inbox" })
            .evaluate((link) => {
              const text = Array.from(link.childNodes).find(
                (child) =>
                  child.nodeType === Node.TEXT_NODE &&
                  child.textContent?.trim(),
              );
              if (!text) throw new Error("Missing sidebar label");
              const range = document.createRange();
              range.selectNodeContents(text);
              return range.getBoundingClientRect().left;
            }),
      ),
    );
    expect([...new Set(labelStarts)]).toEqual([labelStarts[0]]);
    const settingsDrawer = page.getByRole("dialog", { name: "Settings" });
    await moveFocusTo(page, width === 390 ? "Shift+Tab" : "Tab", settings);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL("/settings/account/preferences");
    if (width === 390) {
      const preferences = settingsDrawer.getByRole("link", {
        name: "Preferences",
      });
      await expect(preferences).toBeFocused();
      await page.keyboard.press("Enter");
    }
    await expect(
      page.getByRole("heading", { name: "Preferences", level: 1 }),
    ).toBeVisible();
    await expect(settingsDrawer).toBeHidden();
    await expect(drawer).toBeHidden();

    await page.goto(taskPath);
    await openNavigation();
    const actions = teamActionsOf(page, last.name);
    await moveFocusTo(page, "Tab", actions);
    await page.keyboard.press("Enter");
    await expect(menu.getByRole("menuitem")).toHaveText([
      "Team settings",
      "Members",
      "Views",
      "Leave team…",
    ]);
    const { violations } = await new AxeBuilder({ page })
      .include('[role="menu"]')
      .analyze();
    expect(violations).toEqual([]);
    const teamSettings = menu.getByRole("menuitem", { name: "Team settings" });
    await moveFocusTo(page, "ArrowDown", teamSettings);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`/teams/${last.key}/settings/general`);
    if (width === 390) {
      const section = settingsDrawer.getByRole("list", {
        name: last.name,
        exact: true,
      });
      await expect(
        section.getByRole("link", { name: "General" }),
      ).toBeFocused();
      await expect(
        section.getByRole("link", { name: "Statuses" }),
      ).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
    }
    await expect(settingsDrawer).toBeHidden();
    await expect(page.getByRole("region", { name: "General" })).toBeVisible();
    await expect(drawer).toBeHidden();

    await openSignedIn(page, member.api, taskPath);
    await openNavigation();
    const memberActions = teamActionsOf(page, team.name);
    await moveFocusTo(page, "Tab", memberActions);
    await page.keyboard.press("Enter");
    await expect(menu.getByRole("menuitem")).toHaveText([
      "Members",
      "Views",
      "Leave team…",
    ]);
    await page.keyboard.press("Escape");
    await expect(memberActions).toBeFocused();
    await page.keyboard.press("Enter");
    const leave = menu.getByRole("menuitem", { name: "Leave team…" });
    await moveFocusTo(page, "ArrowDown", leave);
    await page.keyboard.press("Enter");
    const confirmation = page.getByRole("dialog", {
      name: `Leave ${team.name}?`,
    });
    await expect(confirmation).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(confirmation).toBeHidden();
    await expect(memberActions).toBeFocused();
    await expect(page).toHaveURL(taskPath);
  });
}

test("Skip to main content does not block single-key or chord shortcuts, keeps main focusable across a dialog, and does not show or intercept clicks for a pointer", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Shortcut check ${suffix()}`,
      assigneeId: reader.user.id,
    },
  });
  await openSignedIn(page, reader.api, "/my-tasks/assigned");
  const row = page
    .getByRole("main")
    .getByRole("link", { name: task.identifier });
  await expect(row).toBeVisible();

  const skip = page.getByRole("link", { name: "Skip to main content" });
  const workspaceButton = page.getByRole("button", {
    name: workspaceName,
    exact: true,
  });
  const btnBox = await workspaceButton.boundingBox();
  if (!btnBox) throw new Error("Workspace button is visible");
  await page.mouse.move(btnBox.x + 4, btnBox.y + 4);
  expect(
    await skip.evaluate((el) => el.getBoundingClientRect().width <= 1),
  ).toBe(true);

  await page.keyboard.press("Tab");
  await expect(skip).toBeFocused();
  await expect(skip).not.toHaveAttribute("aria-current");
  await page.keyboard.press("?");
  await expect(
    page.getByRole("dialog", { name: "Keyboard shortcuts" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(skip).toBeFocused();

  await page.keyboard.press("Control+k");
  await expect(
    page.getByRole("dialog", { name: "Command menu" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(skip).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  await page.keyboard.press("c");
  await expect(page.getByRole("dialog", { name: "New task" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "New task" })).toHaveCount(0);
  await expect(page.getByRole("main")).toBeFocused();
  await page.keyboard.press("j");
  await expect(row).toBeFocused();

  await page.mouse.click(btnBox.x + 4, btnBox.y + 4);
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
});
