import {
  createFavoriteRoute,
  createProjectRoute,
  createTaskRoute,
  createTeamRoute,
  createViewRoute,
  type Project,
  removeProjectMemberRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { uniqueSuffix, workspaceName } from "./instance.ts";
import { expectEllipsis, expectNoHorizontalScroll } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, workspace } from "./people.ts";
import { signIn, signInWithoutChanges } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

function suffix() {
  return uniqueSuffix().toUpperCase();
}

function viewsLinkOf(container: Page | Locator, teamName: string) {
  return container
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: `Views of ${teamName}`, exact: true });
}

test("a person without any team sees no Views links in the sidebar or drawer, opens the first settings page at /settings, and skips to main on the first Tab", async ({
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
  await expect(nav.getByRole("link", { name: /^Views of / })).toHaveCount(0);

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
  await expect(drawer.getByRole("link", { name: /^Views of / })).toHaveCount(0);
});

test("ten teams keep the sidebar short and in order, open a team's saved views in at most two clicks or taps on desktop and at 390 px, and preserve the keyboard walk", async ({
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
  await signIn(page, reader.credentials);
  await page.goto("/inbox");
  const nav = page.getByRole("navigation", { name: "Main" });
  const viewsLinks = nav.getByRole("link", { name: /^Views of / });
  await expect(viewsLinks).toHaveCount(10);
  for (const [index, team] of teams.entries()) {
    await expect(viewsLinks.nth(index)).toHaveAccessibleName(
      `Views of ${team.name}`,
    );
  }

  const listHeight = await nav
    .getByRole("list")
    .first()
    .evaluate((list) => list.getBoundingClientRect().height);
  expect(listHeight).toBeLessThan(360);
  expect(await nav.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(
    true,
  );

  await nav.getByRole("link", { name: first.name, exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(viewsLinkOf(page, first.name)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    nav.getByRole("link", { name: teams[1]?.name ?? "", exact: true }),
  ).toBeFocused();

  await viewsLinkOf(page, tenth.name).focus();
  await page.keyboard.press("Tab");
  await expect(nav.getByRole("link", { name: "Browse teams" })).toBeFocused();

  await viewsLinkOf(page, tenth.name).click();
  await expect(page).toHaveURL(`/teams/${tenth.key}/views`);
  await expect(page.getByRole("link", { name: "Tenth triage" })).toBeVisible();
  await expect(viewsLinkOf(page, tenth.name)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(
    nav.getByRole("link", { name: tenth.name, exact: true }),
  ).not.toHaveAttribute("aria-current");

  await page.goto("/settings");
  await page.getByRole("link", { name: "Back to app" }).click();
  await viewsLinkOf(page, first.name).click();
  await expect(page).toHaveURL(`/teams/${first.key}/views`);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/tasks/${task.identifier}`);
  await expect(page.getByRole("heading", { name: task.title })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.getByRole("dialog", { name: workspaceName });
  await expect(drawer).toBeVisible();
  await viewsLinkOf(drawer, tenth.name).click();
  await expect(drawer).toHaveCount(0);
  await expect(page).toHaveURL(`/teams/${tenth.key}/views`);
  await expect(page.getByRole("link", { name: "Tenth triage" })).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test("a long team name truncates with an ellipsis while keeping its Views link whole and at least 24 px wide on desktop and at 390 px", async ({
  page,
}) => {
  const { api } = await workspace();
  const name = `東京本社製品開発部門横断品質改善推進担当者連絡会${suffix()}`;
  const team = await api.request(createProjectRoute, {
    body: { key: `L${suffix()}`, name },
  });
  const reader = await newReader(api, team);
  await signIn(page, reader.credentials);
  await page.goto("/inbox");

  const nav = page.getByRole("navigation", { name: "Main" });
  await expectEllipsis(nav.getByText(team.name, { exact: true }));
  const views = viewsLinkOf(page, team.name);
  const box = await views.boundingBox();
  expect(box?.width ?? 0).toBeGreaterThanOrEqual(24);
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(24);
  expect(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await views.click();
  await expect(page).toHaveURL(`/teams/${team.key}/views`);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/activity");
  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.getByRole("dialog", { name: workspaceName });
  await expectEllipsis(drawer.getByText(team.name, { exact: true }));
  const drawerViews = viewsLinkOf(drawer, team.name);
  const narrowBox = await drawerViews.boundingBox();
  expect(narrowBox?.width ?? 0).toBeGreaterThanOrEqual(24);
  expect(narrowBox?.height ?? 0).toBeGreaterThanOrEqual(24);
  await expectNoHorizontalScroll(page);
  await drawerViews.click();
  await expect(drawer).toHaveCount(0);
  await expect(page).toHaveURL(`/teams/${team.key}/views`);
});

test("a private team that the person has left disappears with its Views link, and following a stale Views link after removal shows Not found and clears it from the sidebar", async ({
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
  await signInWithoutChanges(page, credentials);
  const nav = page.getByRole("navigation", { name: "Main" });
  const favorites = nav.getByRole("list", { name: "Favorites" });
  await expect(favorites).toContainText(first.name);
  await viewsLinkOf(page, first.name).click();
  await expect(page).toHaveURL(`/teams/${first.key}/views`);
  await expect(page.getByRole("link", { name: "Secret work" })).toBeVisible();

  await page
    .getByRole("main")
    .getByRole("button", { name: `${first.name} actions` })
    .click();
  await page.getByRole("menuitem", { name: "Leave team…" }).click();
  const refreshing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/v1/favorites", async (route) => {
    refreshing.resolve();
    await release.promise;
    await route.fallback();
  });
  await page
    .getByRole("dialog", { name: `Leave ${first.name}?` })
    .getByRole("button", { name: "Leave team" })
    .click();
  await expect(page).toHaveURL("/teams");
  await expect(
    page.getByRole("main").getByRole("heading", { name: "Teams", level: 1 }),
  ).toBeFocused();
  await expect(viewsLinkOf(page, first.name)).toHaveCount(0);

  const secondViews = viewsLinkOf(page, second.name);
  await refreshing.promise;
  await secondViews.focus();
  await expect(secondViews).toBeFocused();
  release.resolve();
  await expect(favorites).toHaveCount(0);
  await expect(
    nav.getByRole("link", { name: first.name, exact: true }),
  ).toHaveCount(0);
  await owner.api.request(removeProjectMemberRoute, {
    params: { key: second.key, actorId: user.id },
  });
  await expect(secondViews).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/teams/${second.key}/views`);
  await expect(
    page.getByRole("heading", { name: "Not found", level: 1 }),
  ).toBeVisible();
  await expect(
    nav.getByRole("link", { name: second.name, exact: true }),
  ).toHaveCount(0);
  await expect(secondViews).toHaveCount(0);
});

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
  await signIn(page, reader.credentials);
  await page.goto("/my-tasks/assigned");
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
