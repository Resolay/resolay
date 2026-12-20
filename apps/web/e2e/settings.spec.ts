import { randomBytes, randomUUID } from "node:crypto";
import { createProjectRoute, setProjectMemberRoute } from "@resolay/schema";
import { expectFocusShown, moveFocusTo } from "./acceptance/keyboard.ts";
import { admin } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

function suffix() {
  return randomBytes(3).toString("hex").toUpperCase();
}

const administrationRoutes = [
  "/settings/workspace",
  "/settings/members",
  "/settings/security",
  "/settings/api",
  `/settings/api/webhooks/${randomUUID()}`,
  "/settings/applications",
  `/settings/applications/${randomUUID()}`,
  "/settings/audit-log",
];

test("a member's settings list their account pages and only the projects they administer, with no Administration in the settings, the workspace menu or the command menu, no command menu or create buttons while Ctrl+K and C still open them, and the pages they may not manage or that do not exist are refused inside the settings", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const administered = await api.request(createProjectRoute, {
    body: { key: `M${suffix()}`, name: `Managed ${suffix()}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: administered.key, actorId: reader.user.id },
    body: { role: "admin" },
  });
  await signIn(page, reader.credentials);
  await page.goto(`/projects/${administered.key}`);
  await expect(
    page.getByRole("heading", { name: administered.name, level: 1 }),
  ).toBeVisible();

  const menu = await openWorkspaceMenu(page);
  await expect(menu.getByRole("menuitem")).toHaveText(["Settings", "Sign out"]);
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  await expect(page).toHaveURL("/settings/notifications");

  const nav = page.getByRole("navigation", { name: "Settings" });
  await expect(nav).toMatchAriaSnapshot(`
    - navigation "Settings":
      - link "Back to app"
      - heading "Account"
      - list:
        - listitem:
          - link "Notifications"
        - listitem:
          - link "Security & access"
      - heading "Your projects"
      - list:
        - listitem:
          - link "${administered.name}"
  `);
  await expect(
    nav.getByRole("heading", { name: "Administration" }),
  ).toHaveCount(0);
  await expect(nav.getByRole("list").first().getByRole("link")).toHaveText([
    "Notifications",
    "Security & access",
  ]);
  for (const adminOnly of [
    "Workspace",
    "Members",
    "Security",
    "API",
    "Applications",
    "Audit log",
  ]) {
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
  await expect(
    nav.getByRole("link", { name: "Notifications" }),
  ).toHaveAttribute("aria-current", "page");

  await nav.getByRole("link", { name: administered.name }).click();
  await expect(page).toHaveURL(`/projects/${administered.key}/settings`);
  await expect(
    page.getByRole("region", { name: "Name and key" }),
  ).toBeVisible();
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
    commands.filter({ hasText: /Security|Administration/ }),
  ).toHaveCount(0);
  await commands.filter({ hasText: "Go to Settings" }).click();
  await expect(page).toHaveURL("/settings/notifications");
  await expect(palette).toHaveCount(0);

  await page.keyboard.press("c");
  await expect(page.getByRole("dialog", { name: "New task" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  for (const refused of [...administrationRoutes, "/settings/nowhere"]) {
    await page.goto(refused);
    await expect(
      page.getByRole("heading", { name: "Not found" }),
    ).toBeVisible();
    await expect(nav).toBeVisible();
  }

  await page.goto(`/projects/${project.key}/settings`);
  await expect(page.getByRole("alert")).toHaveText(
    "Only project admins and workspace admins manage this project's settings.",
  );
  await expect(page.getByRole("region", { name: "Name and key" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("navigation", { name: "Project settings sections" }),
  ).toHaveCount(0);
});

test("a workspace admin's settings add Administration > Workspace, Members, Security, API, Applications and Audit log in that order and every project, each opens at its own URL, and Back to app returns to the page Settings was opened from", async ({
  page,
}) => {
  const { project } = await workspace();
  await signIn(page, admin);
  await page.goto(`/projects/${project.key}?view=board`);
  await expect(
    page.getByRole("heading", { name: project.name, level: 1 }),
  ).toBeVisible();

  const menu = await openWorkspaceMenu(page);
  await expect(menu.getByRole("menuitem")).toHaveText(["Settings", "Sign out"]);
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  const nav = page.getByRole("navigation", { name: "Settings" });
  await expect(nav.getByRole("heading")).toHaveText([
    "Account",
    "Administration",
    "Your projects",
  ]);
  await expect(nav.getByRole("list").nth(1).getByRole("link")).toHaveText([
    "Workspace",
    "Members",
    "Security",
    "API",
    "Applications",
    "Audit log",
  ]);
  await expect(nav.getByRole("link", { name: project.name })).toBeVisible();

  for (const [name, url, heading] of [
    ["Security & access", "/settings/account/security", "Security & access"],
    ["Workspace", "/settings/workspace", "Workspace"],
    ["Members", "/settings/members", "Members"],
    ["Security", "/settings/security", "Security"],
    ["API", "/settings/api", "API"],
    ["Applications", "/settings/applications", "Applications"],
    ["Audit log", "/settings/audit-log", "Audit log"],
    [project.name, `/projects/${project.key}/settings`, "Settings"],
    ["Notifications", "/settings/notifications", "Notifications"],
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
  await expect(page).toHaveURL(`/projects/${project.key}?view=board`);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await expect(nav).toHaveCount(0);
});

test("project settings links list the visible section headings in page order", async ({
  page,
}) => {
  const { project } = await workspace();
  await signIn(page, admin);
  await page.goto(`/projects/${project.key}/settings`);

  const nav = page.getByRole("navigation", {
    name: "Project settings sections",
  });
  const sections = [
    ["Name and key", "name-and-key"],
    ["Members", "members"],
    ["Statuses", "statuses"],
    ["Labels", "labels"],
    ["Chat channels", "chat-channels"],
  ] as const;
  const titles = sections.map(([title]) => title);
  await expect(nav.getByRole("link")).toHaveText(titles);
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 2 })).toHaveText(titles);
  for (const [name, id] of sections) {
    await expect(nav.getByRole("link", { name, exact: true })).toHaveAttribute(
      "href",
      `#${id}`,
    );
    const heading = main.getByRole("heading", { name, level: 2, exact: true });
    await expect(heading).toHaveAttribute("id", id);
    await expect(heading).toHaveAttribute("tabindex", "-1");
  }
});

test("Enter on the Statuses section link focuses and reveals the heading and adds #statuses to the URL", async ({
  page,
}) => {
  const { project } = await workspace();
  await signIn(page, admin);
  const path = `/projects/${project.key}/settings`;
  await page.goto(path);

  const link = page
    .getByRole("navigation", { name: "Project settings sections" })
    .getByRole("link", { name: "Statuses", exact: true });
  await moveFocusTo(page, "Tab", link);
  await page.keyboard.press("Enter");

  const heading = page.getByRole("heading", { name: "Statuses", level: 2 });
  await expect(page).toHaveURL(`${path}#statuses`);
  await expectFocusShown(page, heading);
  await expect(heading).toBeInViewport({ ratio: 1 });
});

test("visiting project settings with #labels brings the Labels heading into view", async ({
  page,
}) => {
  const { project } = await workspace();
  await signIn(page, admin);
  await page.setViewportSize({ width: 1280, height: 500 });
  const path = `/projects/${project.key}/settings#labels`;
  await page.goto(path);

  await expect(page).toHaveURL(path);
  await expect(
    page.getByRole("heading", { name: "Labels", level: 2 }),
  ).toBeInViewport({ ratio: 1 });
});

test("project settings section links wrap without sideways scrolling at 390 pixels", async ({
  page,
}) => {
  const { project } = await workspace();
  await signIn(page, admin);
  await page.goto(`/projects/${project.key}/settings`);
  await page.setViewportSize({ width: 390, height: 844 });

  const nav = page.getByRole("navigation", {
    name: "Project settings sections",
  });
  const links = nav.getByRole("link");
  await expect(links).toHaveCount(5);
  await expect
    .poll(() =>
      links.evaluateAll(
        (items) =>
          new Set(items.map((link) => link.getBoundingClientRect().top)).size,
      ),
    )
    .toBeGreaterThan(1);
  await expect
    .poll(() =>
      nav.evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true);
  await expectNoHorizontalScroll(page);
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
  await signIn(page, admin);
  await page.goto("/settings/account/security");
  await expect(page).toHaveURL("/settings/account/security");
  await expect(
    page.getByRole("heading", { name: "Security & access", level: 1 }),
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
  await expect(page).toHaveURL("/settings/account/security");
  await expect(
    nav.getByRole("link", { name: "Security & access" }),
  ).toHaveAttribute("aria-current", "page");
  await expect(
    nav.getByRole("link", { name: "Back to app" }),
  ).not.toHaveAttribute("aria-current");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(control).toBeFocused();

  await control.click();
  await nav.getByRole("link", { name: "Security", exact: true }).click();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL("/settings/security");
  await expect(
    page.getByRole("heading", { name: "Security", exact: true, level: 1 }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);

  await control.click();
  await nav.getByRole("link", { name: project.name, exact: true }).click();
  await expect(page).toHaveURL(`/projects/${project.key}/settings`);
  await expect(page.getByRole("region", { name: "Statuses" })).toBeVisible();
  await expectNoHorizontalScroll(page);
  const name = await page.getByLabel("Name", { exact: true }).boundingBox();
  const key = await page.getByLabel("Key", { exact: true }).boundingBox();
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
