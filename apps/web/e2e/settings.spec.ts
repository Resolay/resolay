import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import {
  createAgentRoute,
  createProjectRoute,
  createWebhookRoute,
  type ProjectRole,
  registerAdminOAuthClientRoute,
  setProjectMemberRoute,
  updateProjectRoute,
  updateWebhookRoute,
} from "@resolay/schema";
import { expectFocusShown, tabbableControls } from "./acceptance/keyboard.ts";
import { test as isolatedTest } from "./empty-workspace.ts";
import { admin, serverUrl, uniqueSuffix, workspaceName } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

function suffix() {
  return uniqueSuffix().toUpperCase();
}

const accountPages = [
  ["Preferences", "/settings/account/preferences"],
  ["Notifications", "/settings/account/notifications"],
  ["Security & access", "/settings/account/security"],
  ["API keys", "/settings/account/api-keys"],
] as const;

const administrationPages = [
  ["Workspace", "/settings/admin/workspace"],
  ["Members", "/settings/admin/members"],
  ["Security", "/settings/admin/security"],
  ["Agents", "/settings/admin/agents"],
  ["Webhooks", "/settings/admin/webhooks"],
  ["GitHub", "/settings/admin/github"],
  ["OAuth clients", "/settings/admin/oauth-clients"],
  ["Audit log", "/settings/admin/audit-log"],
] as const;

const accountLabels = accountPages.map(([label]) => label);
const administrationLabels = administrationPages.map(([label]) => label);

const teamSections = [
  ["general", "General"],
  ["members", "Members"],
  ["access", "Access"],
  ["statuses", "Statuses"],
  ["labels", "Labels"],
  ["templates", "Templates"],
  ["pull-requests", "Pull requests"],
  ["chat-channels", "Chat channels"],
  ["webhooks", "Webhooks"],
  ["delete-team", "Delete team"],
] as const;

function sectionHeading(page: Page, name: string) {
  return page
    .getByRole("main")
    .getByRole("heading", { name, level: 1, exact: true });
}

test("a member sees only account pages and administered projects, hides Administration links, commands and main/create controls while keeping Ctrl+K and C, gets Not found on Administration routes and real or unknown details without admin-only API requests, and cannot edit another project's settings", async ({
  browser,
  page,
}) => {
  test.setTimeout(90_000);
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const agentName = `Boundary agent ${suffix()}`;
  const agent = await api.request(createAgentRoute, {
    body: {
      handle: `boundary-${suffix().toLowerCase()}`,
      displayName: agentName,
    },
  });
  const webhookName = `Boundary webhook ${suffix()}`;
  const createdWebhook = await api.request(createWebhookRoute, {
    body: {
      resource: "workspace",
      url: `http://127.0.0.1:9/${randomUUID()}`,
      description: webhookName,
    },
  });
  const webhook = await api.request(updateWebhookRoute, {
    params: { id: createdWebhook.id },
    body: { disabledReason: "paused" },
  });
  const oauthClientName = `Boundary OAuth client ${suffix()}`;
  const oauthClient = await api.request(registerAdminOAuthClientRoute, {
    body: {
      name: oauthClientName,
      redirectUris: ["http://127.0.0.1:9/callback"],
      tokenEndpointAuthMethod: "none",
    },
  });
  const realAdministrationDetails = [
    {
      url: `/settings/admin/agents/${agent.id}`,
      heading: agent.displayName,
    },
    {
      url: `/settings/admin/webhooks/${webhook.id}`,
      heading: webhook.description,
    },
    {
      url: `/settings/admin/oauth-clients/${oauthClient.id}`,
      heading: oauthClient.name,
    },
  ];
  const unknownAdministrationDetails = [
    `/settings/admin/agents/${randomUUID()}`,
    `/settings/admin/webhooks/${randomUUID()}`,
    `/settings/admin/oauth-clients/${randomUUID().replaceAll("-", "")}`,
    `/settings/admin/oauth-clients/approvals/${randomUUID()}`,
  ];
  const administered = await api.request(createProjectRoute, {
    body: { key: `M${suffix()}`, name: `Managed ${suffix()}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: administered.key, actorId: reader.user.id },
    body: { role: "admin" },
  });

  const adminContext = await browser.newContext({ baseURL: serverUrl.origin });
  try {
    const adminPage = await adminContext.newPage();
    await installApiSession(adminPage, api);
    for (const detail of realAdministrationDetails) {
      await adminPage.goto(detail.url);
      await expect(adminPage).toHaveURL(detail.url);
      await expect(
        adminPage.getByRole("heading", {
          name: detail.heading,
          exact: true,
          level: 1,
        }),
      ).toBeVisible({ timeout: 15_000 });
      await expect(adminPage).toHaveURL(detail.url);
    }
  } finally {
    await adminContext.close();
  }
  const adminOnlyApiPath =
    /^\/api\/v1\/(?:admin(?:\/|$)|agents(?:\/|$)|audit-entries(?:\/|$)|audit-entry-types(?:\/|$)|invites(?:\/|$)|users(?:\/|$))/;
  const adminOnlyApiRequests: string[] = [];
  const webhookApiRequests: string[] = [];
  let onAdminRoutes = false;
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (adminOnlyApiPath.test(path)) {
      adminOnlyApiRequests.push(`${request.method()} ${path}`);
    }
    if (onAdminRoutes && /^\/api\/v1\/webhooks(?:\/|$)/.test(path)) {
      webhookApiRequests.push(`${request.method()} ${path}`);
    }
  });
  await openSignedIn(page, reader.api, `/teams/${administered.key}`);
  await expect(
    page.getByRole("heading", { name: administered.name, level: 1 }),
  ).toBeVisible();

  const menu = await openWorkspaceMenu(page);
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Settings",
    "Keyboard shortcuts",
    "Sign out",
  ]);
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  await expect(page).toHaveURL("/settings/account/preferences");

  const nav = page.getByRole("navigation", { name: "Settings" });
  await expect(nav).toMatchAriaSnapshot(`
    - navigation "Settings":
      - link "Back to app"
      - heading "Account"
      - list "Account":
        - listitem:
          - link "Preferences"
        - listitem:
          - link "Notifications"
        - listitem:
          - link "Security & access"
        - listitem:
          - link "API keys"
      - heading "Your teams"
      - list "Your teams":
        - listitem:
          - link "${administered.name}"
  `);
  await expect(
    nav.getByRole("heading", { name: "Administration" }),
  ).toHaveCount(0);
  await expect(
    nav.getByRole("list", { name: "Account", exact: true }).getByRole("link"),
  ).toHaveText(accountLabels);
  for (const adminOnly of administrationLabels) {
    await expect(
      nav.getByRole("link", { name: adminOnly, exact: true }),
    ).toHaveCount(0);
  }
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Command menu" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: "Create new task" }),
  ).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Preferences" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  await nav.getByRole("link", { name: administered.name }).click();
  await expect(page).toHaveURL(`/teams/${administered.key}/settings/general`);
  await expect(sectionHeading(page, "General")).toBeVisible();
  await expect(nav.getByRole("link", { name: "General" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const members = nav
    .getByRole("list", { name: administered.name, exact: true })
    .getByRole("link", { name: "Members", exact: true });
  await members.click();
  await expect(page).toHaveURL(`/teams/${administered.key}/settings/members`);
  const readerRole = page.getByLabel(`Role of ${reader.user.displayName}`);
  await expect(readerRole).toHaveValue("admin");
  for (const role of [readerRole, page.getByLabel("Role", { exact: true })]) {
    await expect(role.getByRole("option")).toHaveText(["Team owner", "Member"]);
  }
  await expect(members).toHaveAttribute("aria-current", "page");
  await expect(
    nav.getByRole("link", { name: "Back to app" }),
  ).not.toHaveAttribute("aria-current");

  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog");
  const commands = palette.getByRole("option");
  await expect(commands.first()).toBeVisible();
  await expect(commands.filter({ hasText: "Go to Settings" })).toHaveCount(1);
  await expect(
    commands.filter({
      hasText:
        /Workspace|Members|Security|(?<!Go to )Agents|Webhooks|GitHub|OAuth clients|Audit log|Administration/,
    }),
  ).toHaveCount(0);
  await commands.filter({ hasText: "Go to Settings" }).click();
  await expect(page).toHaveURL("/settings/account/notifications");
  await expect(
    page.getByRole("heading", { name: "Notifications", level: 1 }),
  ).toBeVisible();
  await expect(palette).toHaveCount(0);

  await page.keyboard.press("c");
  await expect(page.getByRole("dialog", { name: "New task" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  onAdminRoutes = true;
  for (const refused of [
    ...administrationPages.map(([, path]) => path),
    "/settings/admin/audit-log?type=login",
    ...realAdministrationDetails.map(({ url }) => url),
    ...unknownAdministrationDetails,
    "/settings/nowhere",
  ]) {
    await page.goto(refused);
    await expect(
      page.getByRole("heading", { name: "Not found" }),
    ).toBeVisible();
    await expect(nav).toBeVisible();
    await expect(
      nav.getByRole("link", { name: administered.name }),
    ).toBeVisible();
    await expect(page).toHaveURL(refused);
  }
  onAdminRoutes = false;
  expect(adminOnlyApiRequests).toEqual([]);
  expect(webhookApiRequests).toEqual([]);

  await page.goto(`/teams/${project.key}/settings`);
  await expect(page.getByRole("alert")).toHaveText(
    "Only team owners and workspace admins manage this team's settings.",
  );
  await expect(page.getByRole("main").getByRole("region")).toHaveCount(0);
  await expect(
    nav.locator(`a[href^="/teams/${project.key}/settings"]`),
  ).toHaveCount(0);
});

test("a workspace admin sees Account, Administration and Your teams in order, each page opens at its own URL, and Back to app returns to the page Settings was opened from", async ({
  page,
}) => {
  const { api, project } = await workspace();
  await openSignedIn(page, api, `/teams/${project.key}?view=board`);
  await expect(
    page.getByRole("heading", { name: project.name, level: 1 }),
  ).toBeVisible();

  const menu = await openWorkspaceMenu(page);
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Settings",
    "Keyboard shortcuts",
    "Sign out",
  ]);
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  const nav = page.getByRole("navigation", { name: "Settings" });
  await expect(nav.getByRole("heading")).toHaveText([
    "Account",
    "Administration",
    "Your teams",
  ]);
  await expect(
    nav.getByRole("list", { name: "Account", exact: true }).getByRole("link"),
  ).toHaveText(accountLabels);
  await expect(
    nav
      .getByRole("list", { name: "Administration", exact: true })
      .getByRole("link"),
  ).toHaveText(administrationLabels);
  await expect(nav.getByRole("link", { name: project.name })).toBeVisible();

  for (const [name, url, heading = name] of [
    ...accountPages,
    ...administrationPages,
    [project.name, `/teams/${project.key}/settings/general`, "General"],
  ] as const) {
    const link = nav.getByRole("link", { name, exact: true });
    await link.click();
    await expect(page).toHaveURL(url);
    await expect(
      page.getByRole("heading", { name: heading, exact: true, level: 1 }),
    ).toBeVisible();
    await expect(
      nav.getByRole("link", { name: heading, exact: true }),
    ).toHaveAttribute("aria-current", "page");
  }

  await nav.getByRole("link", { name: "Security", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Connected identity providers" }),
  ).toBeVisible();

  await nav.getByRole("link", { name: "Back to app" }).click();
  await expect(page).toHaveURL(`/teams/${project.key}?view=board`);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await expect(nav).toHaveCount(0);
});

test.describe("settings at 390 pixels by touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("account settings take three taps from the app", async ({ page }) => {
    const { api } = await workspace();
    const drawer = page.getByRole("dialog", { name: "Settings", exact: true });
    const menuButton = page.getByRole("button", { name: "Open navigation" });
    const fromSidebar = async () => {
      await menuButton.tap();
      await page
        .getByRole("navigation", { name: "Main" })
        .getByRole("link", { name: "Settings", exact: true })
        .tap();
    };
    await openSignedIn(page, api, "/inbox");
    await fromSidebar();
    const preferences = drawer.getByRole("link", { name: "Preferences" });
    await expect(preferences).toBeFocused();
    await preferences.tap();
    await expect(drawer).toBeHidden();
    await expect(sectionHeading(page, "Preferences")).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL("/inbox");

    await fromSidebar();
    await drawer.getByRole("link", { name: "Notifications" }).tap();
    await expect(drawer).toBeHidden();
    await expect(sectionHeading(page, "Notifications")).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL("/inbox");

    await fromSidebar();
    await drawer.getByRole("link", { name: "API keys" }).tap();
    await expect(drawer).toBeHidden();
    await expect(sectionHeading(page, "API keys")).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL("/inbox");

    await fromSidebar();
    await expect(drawer).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL("/inbox");
    await expect(drawer).toBeHidden();

    await menuButton.tap();
    await page.getByRole("button", { name: workspaceName, exact: true }).tap();
    const menu = page.getByRole("menu");
    await menu.getByRole("menuitem", { name: "Settings" }).tap();
    await expect(drawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(sectionHeading(page, "Preferences")).toBeVisible();
    await expect(page.getByRole("button", { name: "Settings" })).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL("/inbox");
    await page.goForward();
    await expect(sectionHeading(page, "Preferences")).toBeVisible();
    await expect(drawer).toBeHidden();
    await page.goBack();

    await fromSidebar();
    await expect(drawer).toBeVisible();
    await page.reload();
    await expect(sectionHeading(page, "Preferences")).toBeVisible();
    await expect(drawer).toBeHidden();
    await page.goBack();
    await expect(page).toHaveURL("/inbox");
  });

  test("team statuses take four taps from the app", async ({ page }) => {
    const { api, project } = await workspace();
    const drawer = page.getByRole("dialog", { name: "Settings", exact: true });
    const team = drawer.getByRole("list", { name: project.name, exact: true });
    const general = team.getByRole("link", { name: "General" });
    const statuses = team.getByRole("link", { name: "Statuses" });
    const nav = page.getByRole("navigation", { name: "Main" });
    const chooseTeamSettings = () =>
      page.getByRole("menuitem", { name: "Team settings", exact: true }).tap();
    await openSignedIn(page, api, "/inbox");
    await page.getByRole("button", { name: "Open navigation" }).tap();
    await nav
      .getByRole("button", { name: `${project.name} actions`, exact: true })
      .tap();
    await chooseTeamSettings();
    await expect(general).toBeFocused();
    await expect(general).toBeInViewport({ ratio: 1 });
    await expect(statuses).toBeInViewport({ ratio: 1 });
    await statuses.tap();
    await expect(drawer).toBeHidden();
    await expect(sectionHeading(page, "Statuses")).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL("/inbox");

    const teamPage = `/teams/${project.key}`;
    await page.goto(teamPage);
    await page
      .getByRole("button", {
        name: `${project.name} page actions`,
        exact: true,
      })
      .tap();
    await chooseTeamSettings();
    await expect(general).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(sectionHeading(page, "General")).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(teamPage);
  });
});

test("below 768 pixels a deep settings URL opens as it is, a Settings control shows the settings navigation in a drawer without changing the URL, choosing a page closes it, and nothing scrolls sideways or overlaps at 390 pixels", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const elsewhere = await api.request(createProjectRoute, {
    body: { key: `E${suffix()}`, name: `Elsewhere ${suffix()}` },
  });
  await newReader(api, elsewhere);
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, api, "/settings/admin/webhooks");
  await expect(page).toHaveURL("/settings/admin/webhooks");
  await expect(
    page.getByRole("heading", { name: "Webhooks", level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Settings" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Command menu" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: "Create new task" }),
  ).toHaveCount(0);
  await expectNoHorizontalScroll(page);

  const control = page.getByRole("button", { name: "Settings" });
  await control.click();
  const drawer = page.getByRole("dialog", { name: "Settings" });
  const nav = drawer.getByRole("navigation", { name: "Settings" });
  await expect(nav).toBeVisible();
  await expect(
    nav.getByRole("list", { name: "Account", exact: true }).getByRole("link"),
  ).toHaveText(accountLabels);
  await expect(
    nav
      .getByRole("list", { name: "Administration", exact: true })
      .getByRole("link"),
  ).toHaveText(administrationLabels);
  await expect(page).toHaveURL("/settings/admin/webhooks");
  await expect(nav.getByRole("link", { name: "Webhooks" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(
    nav.getByRole("link", { name: "Back to app" }),
  ).not.toHaveAttribute("aria-current");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(control).toBeFocused();

  await control.click();
  await nav.getByRole("link", { name: "Security", exact: true }).click();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL("/settings/admin/security");
  await expect(
    page.getByRole("heading", { name: "Security", exact: true, level: 1 }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);

  await control.click();
  await nav.getByRole("link", { name: project.name, exact: true }).click();
  await expect(page).toHaveURL(`/teams/${project.key}/settings/general`);
  await expect(page.getByRole("region", { name: "General" })).toBeVisible();
  await expectNoHorizontalScroll(page);
  const [name, key] = await boxesOf(
    page.getByLabel("Name", { exact: true }),
    page.getByLabel("Key", { exact: true }),
  );
  if (name === null || key === null) throw new Error("Name and Key are shown");
  expect(
    name.x + name.width <= key.x || name.y + name.height <= key.y,
    "Key starts after Name ends, beside it or below it",
  ).toBe(true);

  await control.click();
  await nav.getByRole("link", { name: "Back to app" }).click();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL("/my-tasks/assigned");
  await expect(
    page.getByRole("button", { name: "Open navigation" }),
  ).toBeVisible();
});

isolatedTest(
  "the settings navigation reveals the current page in a short sidebar and drawer",
  async ({ emptyWorkspace: { page, url } }) => {
    const { api } = await workspace(url);
    await api.request(createProjectRoute, {
      body: { key: "BRK", name: "Brook" },
    });
    await api.request(createProjectRoute, {
      body: { key: "HLL", name: "Hill" },
    });
    const team = await api.request(createProjectRoute, {
      body: { key: "WST", name: "West" },
    });
    const path = `/teams/${team.key}/settings/delete-team`;
    await page.setViewportSize({ width: 1280, height: 600 });
    await openSignedIn(page, api, path);
    const nav = page.getByRole("navigation", { name: "Settings" });
    const current = nav.getByRole("link", { name: "Delete team", exact: true });
    const expectCurrent = async () => {
      await expect(current).toHaveAttribute("aria-current", "page");
      await expect(current).toBeInViewport({ ratio: 1 });
      await expect(sectionHeading(page, "Delete team")).toBeInViewport();
      expect(await page.evaluate(() => scrollY)).toBe(0);
    };
    await expectCurrent();
    await page.reload();
    await expectCurrent();

    const webhooks = nav.locator(
      `a[href="/teams/${team.key}/settings/webhooks"]`,
    );
    await expect(webhooks).toBeInViewport({ ratio: 1 });
    const before = await webhooks.boundingBox();
    await webhooks.click();
    await expect(webhooks).toHaveAttribute("aria-current", "page");
    await expect(sectionHeading(page, "Webhooks")).toBeVisible();
    expect(await webhooks.boundingBox()).toEqual(before);

    await page.setViewportSize({ width: 390, height: 600 });
    await page.goto(path);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(current).toHaveAttribute("aria-current", "page");
    await expect(current).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => scrollY)).toBe(0);
  },
);

test("the narrow settings drawer opens on the current page", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { api } = await workspace();
  const tag = suffix();
  let team = await api.request(createProjectRoute, {
    body: { key: `F${tag}0`, name: `Focus ${tag} 0` },
  });
  for (let index = 1; index < 24; index++) {
    team = await api.request(createProjectRoute, {
      body: {
        key: `F${tag}${index.toString(32).toUpperCase()}`,
        name: `Focus ${tag} ${index}`,
      },
    });
  }
  await page.setViewportSize({ width: 390, height: 600 });
  await openSignedIn(page, api, `/teams/${team.key}/settings/general`);
  const nav = page.getByRole("navigation", { name: "Settings" });
  const trigger = page.getByRole("button", { name: "Settings", exact: true });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(nav).toBeVisible();

  const createTeam = nav.getByRole("button", {
    name: "Create team",
    exact: true,
  });
  await expect(createTeam).not.toBeInViewport();
  const current = nav.locator('a[aria-current="page"]');
  const teamLink = nav.getByRole("link", { name: team.name, exact: true });
  await expect(current).toHaveAccessibleName("General");
  await expect(current).toBeFocused();
  await expect(current).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Shift+Tab");
  await expectFocusShown(page, teamLink);
  await expect(teamLink).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Tab");
  await expectFocusShown(page, current);
  await expect(current).toBeInViewport({ ratio: 1 });
});

async function settingsTeam(page: Page, width: number, role: ProjectRole) {
  const { api, project } = await workspace();
  const tag = suffix();
  const team = await api.request(createProjectRoute, {
    body: { key: `OLD${tag}`, name: `Orchard ${tag}`, visibility: "public" },
  });
  const reader = await newReader(api, team);
  if (role === "admin") {
    await api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: reader.user.id },
      body: { role },
    });
  }
  await page.setViewportSize({ width, height: 844 });
  await installApiSession(page, reader.api);
  return {
    api,
    project,
    tag,
    team,
    reader,
    base: `/teams/${team.key}/settings`,
  };
}

const settingsNavigation = (page: Page) =>
  page.getByRole("navigation", { name: "Settings" });

async function tabToSetting(page: Page, target: Locator) {
  const backwards = await target.evaluate((element) => {
    const focused = document.activeElement;
    return (
      focused &&
      element.compareDocumentPosition(focused) &
        Node.DOCUMENT_POSITION_FOLLOWING
    );
  });
  const key = backwards ? "Shift+Tab" : "Tab";
  const limit = (await tabbableControls(page, "body")).length + 2;
  for (let step = 0; step < limit; step++) {
    if (await target.evaluate((element) => element === document.activeElement))
      break;
    await page.keyboard.press(key);
  }
  await expectFocusShown(page, target);
}

async function openSettingsWithKeyboard(page: Page, width: number) {
  if (width === 1280) return;
  await tabToSetting(
    page,
    page.getByRole("button", { name: "Settings", exact: true }),
  );
  await page.keyboard.press("Enter");
  await expect(settingsNavigation(page)).toBeVisible();
}

async function showsTeamSettingsPage(
  page: Page,
  width: number,
  url: string,
  heading: string,
) {
  await expect(page).toHaveURL(url);
  const title = sectionHeading(page, heading);
  await expect(title).toBeInViewport();
  await expect(
    page.getByRole("region", { name: heading, exact: true }),
  ).toBeVisible();
  if (width === 390) {
    const [bar, shown] = await boxesOf(page.getByRole("banner").first(), title);
    expect(shown.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  }
  await expect(
    page.getByRole("main").getByRole("heading", { level: 1 }),
  ).toHaveText(heading);
}

for (const width of [1280, 390]) {
  test(`team settings pages open by keyboard at ${width} pixels`, async ({
    page,
  }) => {
    const { api, project, team, reader, base } = await settingsTeam(
      page,
      width,
      "admin",
    );
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: reader.user.id },
      body: { role: "admin" },
    });
    await page.goto("/settings/account/preferences");
    const nav = settingsNavigation(page);
    const teamLinks = nav.locator(`a[href^="${base}/"]`);
    const linkTo = (name: string) =>
      teamLinks.and(nav.getByRole("link", { name, exact: true }));
    const followLink = async (name: string) => {
      await openSettingsWithKeyboard(page, width);
      await tabToSetting(page, linkTo(name));
      await page.keyboard.press("Enter");
      if (width === 390) await expect(nav).toBeHidden();
    };

    await followLink(team.name);
    await showsTeamSettingsPage(page, width, `${base}/general`, "General");
    await openSettingsWithKeyboard(page, width);
    const links = teamLinks.filter({ hasNotText: team.name });
    await expect(links).toHaveText(teamSections.map(([, title]) => title));
    const folded = nav.locator(`a[href^="/teams/${project.key}/settings/"]`);
    await expect(folded).toHaveAccessibleName(project.name);
    await tabToSetting(page, nav.getByRole("button", { name: "Create team" }));
    await page.keyboard.press("Enter");
    const createTeam = page.getByRole("dialog", { name: "Create team" });
    await expect(createTeam).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(createTeam).toBeHidden();

    for (const [section, title] of [
      ...teamSections.slice(1),
      teamSections[0],
    ]) {
      await followLink(title);
      await showsTeamSettingsPage(page, width, `${base}/${section}`, title);
      if (width === 1280) await expect(linkTo(title)).toBeFocused();
    }
  });

  test(`team settings pages retain their addresses through reload and history at ${width} pixels`, async ({
    page,
  }) => {
    test.setTimeout(width === 1280 ? 45_000 : 55_000);
    const { team, base } = await settingsTeam(page, width, "admin");
    const nav = settingsNavigation(page);
    const links = nav
      .locator(`a[href^="${base}/"]`)
      .filter({ hasNotText: team.name });
    await page.goto(`${base}/general`);

    let previous: [string, string] = [`${base}/general`, "General"];
    for (const [section, title] of [
      ...teamSections.slice(1),
      teamSections[0],
    ]) {
      const path = `${base}/${section}`;
      if (width === 390)
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
      await links
        .and(nav.getByRole("link", { name: title, exact: true }))
        .click();
      await page.waitForURL(path);
      await page.reload();
      await showsTeamSettingsPage(page, width, path, title);
      await openSettingsWithKeyboard(page, width);
      await expect(links.and(page.locator('[aria-current="page"]'))).toHaveText(
        title,
      );
      if (width === 390) await page.keyboard.press("Escape");
      await page.goBack();
      await showsTeamSettingsPage(page, width, ...previous);
      await page.goForward();
      await showsTeamSettingsPage(page, width, path, title);
      previous = [path, title];
      await expectNoHorizontalScroll(page);
      if (section === "members" || section === "general") {
        const { violations } = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        expect(violations).toEqual([]);
      }
    }
  });

  test(`old and renamed team settings addresses open at ${width} pixels`, async ({
    page,
  }) => {
    const { api, tag, team, base } = await settingsTeam(page, width, "admin");
    const nav = settingsNavigation(page);

    await page.goto(base);
    await showsTeamSettingsPage(page, width, base, "General");
    await page.goto(`${base}?source=old#statuses`);
    await showsTeamSettingsPage(
      page,
      width,
      `${base}/statuses?source=old`,
      "Statuses",
    );
    await page.goBack();
    await showsTeamSettingsPage(page, width, base, "General");
    await page.goForward();
    await showsTeamSettingsPage(
      page,
      width,
      `${base}/statuses?source=old`,
      "Statuses",
    );
    await page.goto(`${base}#name-and-key`);
    await showsTeamSettingsPage(page, width, `${base}/general`, "General");
    await page.goto(`${base}/unknown`);
    await expect(sectionHeading(page, "Not found")).toBeVisible();

    const key = `NEW${tag}`;
    await api.request(updateProjectRoute, {
      params: { key: team.key },
      body: { key },
    });
    const renamed = `/teams/${key}/settings`;
    await page.goto(`${base}/statuses`);
    await showsTeamSettingsPage(page, width, `${renamed}/statuses`, "Statuses");
    await openSettingsWithKeyboard(page, width);
    await expect(nav.locator(`a[href="${renamed}/statuses"]`)).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  test(`a team member sees a settings notice and no team navigation at ${width} pixels`, async ({
    page,
  }) => {
    const { base } = await settingsTeam(page, width, "member");
    const nav = settingsNavigation(page);
    for (const [section, title] of teamSections) {
      await page.goto(`${base}/${section}`);
      await expect(sectionHeading(page, title)).toBeVisible();
      await expect(page.getByRole("alert")).toHaveText(
        "Only team owners and workspace admins manage this team's settings.",
      );
      await expect(page.getByRole("main").getByRole("region")).toHaveCount(0);
      if (width === 390)
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
      await expect(nav).toBeVisible();
      await expect(nav.locator(`a[href^="${base}"]`)).toHaveCount(0);
    }
  });
}

for (const destination of ["webhook", "filtered audit log"] as const) {
  test(`a signed-out direct link to a ${destination} returns there after sign-in and survives reload`, async ({
    page,
  }) => {
    let url = "/settings/admin/audit-log?type=userUpdate";
    let heading = "Audit log";
    if (destination === "webhook") {
      const { api } = await workspace();
      heading = `Deploys ${suffix()}`;
      const webhook = await api.request(createWebhookRoute, {
        body: {
          resource: "workspace",
          url: "http://127.0.0.1:9/hooks",
          description: heading,
        },
      });
      url = `/settings/admin/webhooks/${webhook.id}`;
    }

    await page.goto(url);
    await expect(page).toHaveURL(
      (current) =>
        current.pathname === "/sign-in" &&
        current.searchParams.get("redirect") === url,
    );
    await page.getByLabel("Email").fill(admin.email);
    await page.getByLabel("Password").fill(admin.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(url);
    const title = page.getByRole("heading", {
      name: heading,
      exact: true,
      level: 1,
    });
    await expect(title).toBeVisible();

    await page.reload();
    await expect(page).toHaveURL(url);
    await expect(title).toBeVisible();
    if (destination === "filtered audit log") {
      await expect(
        page.getByRole("button", { name: "Type userUpdate" }),
      ).toBeVisible();
    }
  });
}

test("/settings opens the first visible settings page, and Settings in the workspace menu stays a link that opens a new tab on Ctrl+click and middle-click", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const [firstHeading, firstPath] = accountPages[0];
  await openSignedIn(page, reader.api, "/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();

  await page.goto("/settings");
  await expect(page).toHaveURL(firstPath);
  await expect(
    page.getByRole("heading", { name: firstHeading, exact: true, level: 1 }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("/inbox");

  for (const clickOptions of [
    { modifiers: ["Control" as const] },
    { button: "middle" as const },
  ]) {
    const menu = await openWorkspaceMenu(page);
    const opened = page.context().waitForEvent("page");
    await menu.getByRole("menuitem", { name: "Settings" }).click(clickOptions);
    const tab = await opened;
    await expect(tab).toHaveURL(firstPath);
    await tab.close();
    await expect(page).toHaveURL("/inbox");
    if (await menu.isVisible()) await page.keyboard.press("Escape");
  }

  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  await expect(page).toHaveURL("/settings/account/preferences");
});
