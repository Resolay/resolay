import { randomUUID } from "node:crypto";
import {
  createAgentRoute,
  createProjectRoute,
  createWebhookRoute,
  registerAdminOAuthClientRoute,
  setProjectMemberRoute,
  updateWebhookRoute,
} from "@resolay/schema";
import { admin, serverUrl, uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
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
  "Name and key",
  "Members",
  "Access",
  "Statuses",
  "Pull requests",
  "Templates",
  "Labels",
  "Chat channels",
  "Webhooks",
  "Delete team",
];

function sectionLinks(page: Page) {
  return page
    .getByRole("navigation", { name: "Sections on this page" })
    .getByRole("link");
}

function sectionHeading(page: Page, name: string) {
  return page.getByRole("main").getByRole("heading", { name, level: 2 });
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
      - list:
        - listitem:
          - link "Preferences"
        - listitem:
          - link "Notifications"
        - listitem:
          - link "Security & access"
        - listitem:
          - link "API keys"
      - heading "Your teams"
      - list:
        - listitem:
          - link "${administered.name}"
  `);
  await expect(
    nav.getByRole("heading", { name: "Administration" }),
  ).toHaveCount(0);
  await expect(nav.getByRole("list").first().getByRole("link")).toHaveText(
    accountLabels,
  );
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
  await expect(page).toHaveURL(`/teams/${administered.key}/settings`);
  await expect(
    page.getByRole("region", { name: "Name and key" }),
  ).toBeVisible();
  const readerRole = page.getByLabel(`Role of ${reader.user.displayName}`);
  await expect(readerRole).toHaveValue("admin");
  for (const role of [readerRole, page.getByLabel("Role", { exact: true })]) {
    await expect(role.getByRole("option")).toHaveText(["Team owner", "Member"]);
  }
  await expect(
    nav.getByRole("link", { name: administered.name }),
  ).toHaveAttribute("aria-current", "page");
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
  await expect(sectionLinks(page)).toHaveCount(0);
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
  await expect(nav.getByRole("list").first().getByRole("link")).toHaveText(
    accountLabels,
  );
  await expect(nav.getByRole("list").nth(1).getByRole("link")).toHaveText(
    administrationLabels,
  );
  await expect(nav.getByRole("link", { name: project.name })).toBeVisible();

  for (const [name, url, heading = name] of [
    ...accountPages,
    ...administrationPages,
    [project.name, `/teams/${project.key}/settings`, "Settings"],
  ] as const) {
    const link = nav.getByRole("link", { name, exact: true });
    await link.click();
    await expect(page).toHaveURL(url);
    await expect(
      page.getByRole("heading", { name: heading, exact: true, level: 1 }),
    ).toBeVisible();
    await expect(link).toHaveAttribute("aria-current", "page");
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
  await expect(nav.getByRole("list").first().getByRole("link")).toHaveText(
    accountLabels,
  );
  await expect(nav.getByRole("list").nth(1).getByRole("link")).toHaveText(
    administrationLabels,
  );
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
  await expect(page).toHaveURL(`/teams/${project.key}/settings`);
  await expect(page.getByRole("region", { name: "Statuses" })).toBeVisible();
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

test("the Team settings link to their sections in page order, and with the keyboard alone a link sets the fragment, shows the section and focuses its heading, again when it is followed twice, and Back returns to the link and the earlier scroll position", async ({
  page,
}) => {
  const { api, project } = await workspace();
  await page.setViewportSize({ width: 1280, height: 400 });
  await openSignedIn(page, api, `/teams/${project.key}/settings`);
  const links = sectionLinks(page);
  await expect(links).toHaveText(teamSections);
  await expect(
    page.getByRole("main").getByRole("heading", { level: 2 }),
  ).toHaveText(teamSections);

  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to main content" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();

  await page.evaluate(
    "new Promise((scrolled) => { addEventListener('scroll', scrolled, { once: true }); scrollTo(0, 40); }).then(() => {})",
  );
  await links.first().focus();
  for (const _ of [
    "Members",
    "Access",
    "Statuses",
    "Pull requests",
    "Templates",
    "Labels",
  ]) {
    await page.keyboard.press("Tab");
  }
  const link = links.filter({ hasText: "Labels" });
  const heading = sectionHeading(page, "Labels");
  await expect(link).toBeFocused();
  await expect(heading).not.toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/teams/${project.key}/settings#labels`);
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  await expect(links.and(page.locator("[aria-current]"))).toHaveText("Labels");

  await page.goBack();
  await expect(page).toHaveURL(`/teams/${project.key}/settings`);
  await expect(link).toBeFocused();
  await expect.poll(() => page.evaluate("scrollY")).toBe(40);

  await page.keyboard.press("Enter");
  await expect(heading).toBeFocused();
  await link.focus();
  await expect(heading).not.toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
});

test("at 390 pixels the Team settings open at the section in the fragment, below the top bar and with its heading focused, and the section links wrap without sideways scrolling", async ({
  page,
}) => {
  const { api, project } = await workspace();
  await page.setViewportSize({ width: 390, height: 500 });
  await openSignedIn(page, api, `/teams/${project.key}/settings#statuses`);
  const heading = sectionHeading(page, "Statuses");
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  const [bar, shown] = await boxesOf(page.getByRole("banner").first(), heading);
  if (bar === null || shown === null) throw new Error("Both are on screen");
  expect(shown.y).toBeGreaterThanOrEqual(bar.y + bar.height);

  await expectNoHorizontalScroll(page);
  const links = sectionLinks(page);
  await expect(links).toHaveText(teamSections);
  const [first, last] = await boxesOf(links.first(), links.last());
  if (first === null || last === null) throw new Error("The links are shown");
  expect(last.y).toBeGreaterThanOrEqual(first.y + first.height);
});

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
