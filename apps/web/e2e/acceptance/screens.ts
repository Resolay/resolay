import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import type {
  GitHubConnection,
  ListedProjectMember,
  Project,
} from "@resolay/schema";
import { readAcmeWebFromGitHub } from "../github-details.ts";
import { serverUrl } from "../instance.ts";
import { propertyChip } from "../property-chips.ts";
import { signIn } from "../sign-in.ts";
import { fetchFromItsOwnAddress, fromItsOwnAddress } from "../test.ts";
import { frozenNow, type PersonaId, personas, type World } from "./world.ts";

export type AreaId =
  | "shell"
  | "myTasks"
  | "listAndBoard"
  | "taskDetail"
  | "composeAndCommands"
  | "settings"
  | "signIn";

export type Area = { name: string; visualCheck: string };

export const acceptanceAreas: Record<AreaId, Area> = {
  shell: {
    name: "Shell",
    visualCheck: "No horizontal scroll at 390px",
  },
  myTasks: {
    name: "My tasks",
    visualCheck:
      "The tab row, breadcrumb and grouping read clearly, empty and populated",
  },
  listAndBoard: {
    name: "List and board",
    visualCheck: "Board overflow stays inside its region",
  },
  taskDetail: {
    name: "Task detail",
    visualCheck: "No truncated action labels at 200% zoom",
  },
  composeAndCommands: {
    name: "Compose and commands",
    visualCheck: "Focus ring and errors must be apparent without color alone",
  },
  settings: {
    name: "Settings",
    visualCheck:
      "No key material in artifacts; member view has no admin destinations",
  },
  signIn: {
    name: "Sign-in",
    visualCheck: "The mark and the form stay legible in both themes",
  },
};

type ColorScheme = "light" | "dark";

export type Look = {
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  colorScheme: ColorScheme;
};

export type Variant = Look & { id: string; label: string };

export const zoomedWindows = {
  "1440x900": { viewport: { width: 720, height: 450 }, deviceScaleFactor: 2 },
  "1280x800": { viewport: { width: 640, height: 400 }, deviceScaleFactor: 2 },
} as const;

export const sizes = [
  {
    id: "desktop",
    label: "Desktop 1440×900",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
  },
  {
    id: "narrow",
    label: "Narrow 390×844",
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
  },
  {
    id: "zoom-200",
    label: "200% zoom of 1440×900",
    ...zoomedWindows["1440x900"],
  },
];

export const variants: readonly Variant[] = sizes.flatMap((size) =>
  (["light", "dark"] as const).map((colorScheme) => ({
    id: `${size.id}-${colorScheme}`,
    label: `${size.label}, ${colorScheme}`,
    viewport: size.viewport,
    deviceScaleFactor: size.deviceScaleFactor,
    colorScheme,
  })),
);

type Viewer = PersonaId | "signedOut";

export type Screen = {
  id: string;
  title: string;
  areas: readonly [AreaId, ...AreaId[]];
  viewer: Viewer;
  onlyBelowWidth?: number;
  open(page: Page, world: World): Promise<void>;
  masked?: { count: number; locate(page: Page): Locator };
};

export function appliesTo(
  screen: Screen,
  look: Pick<Look, "viewport">,
): boolean {
  return (
    screen.onlyBelowWidth === undefined ||
    look.viewport.width < screen.onlyBelowWidth
  );
}

type SignedInState = Awaited<ReturnType<BrowserContext["storageState"]>>;

type Credentials = { email: string; password: string };

export type Visitor = Viewer | Credentials;

const signedInStates = new Map<string, Promise<SignedInState>>();

function signedInState(
  browser: Browser,
  credentials: Credentials,
): Promise<SignedInState> {
  const known = signedInStates.get(credentials.email);
  if (known !== undefined) return known;
  const state = (async () => {
    const context = await browser.newContext({ baseURL: serverUrl.origin });
    try {
      await signIn(await context.newPage(), credentials);
      return await context.storageState();
    } finally {
      await context.close();
    }
  })();
  signedInStates.set(credentials.email, state);
  return state;
}

export async function showScreen(
  browser: Browser,
  look: Look,
  screen: Screen,
  world: World,
  use: (page: Page) => Promise<void>,
) {
  const { context, page } = await openPageAs(browser, look, screen.viewer);
  try {
    await page.clock.setFixedTime(frozenNow);
    await page.route("**/notifications/read", (route) =>
      route.fulfill({ status: 204 }),
    );
    await screen.open(page, world);
    await settle(page, world, screen.viewer);
    await use(page);
  } finally {
    await context.close();
  }
}

export async function openPageAs(
  browser: Browser,
  look: Look,
  viewer: Visitor,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    baseURL: serverUrl.origin,
    viewport: look.viewport,
    deviceScaleFactor: look.deviceScaleFactor,
    colorScheme: look.colorScheme,
    reducedMotion: "reduce",
    locale: "en-US",
    timezoneId: "UTC",
    permissions: ["notifications"],
    ...(viewer === "signedOut"
      ? {}
      : {
          storageState: await signedInState(
            browser,
            typeof viewer === "string" ? personas[viewer] : viewer,
          ),
        }),
  });
  await fromItsOwnAddress(context);
  return { context, page: await context.newPage() };
}

async function settle(page: Page, world: World, viewer: Viewer) {
  await expect(page.getByText("Loading…")).toHaveCount(0);
  const sidebar = page.getByRole("navigation", { name: "Main" });
  if (viewer !== "signedOut" && (await sidebar.isVisible())) {
    const unread = world.unreadInbox[viewer];
    await expect(
      sidebar.getByRole("link", {
        name: unread === 0 ? "Inbox" : `Inbox ${unread} unread`,
        exact: true,
      }),
    ).toBeVisible();
  }
  await page.evaluate("document.fonts.ready.then(() => true)");
}

const connectedGitHub: GitHubConnection = {
  appId: 4711,
  slug: "resolay-acme",
  account: "Acme",
  installed: true,
  listedAt: new Date(frozenNow.getTime() - 20_000).toISOString(),
  lastDeliveryAt: new Date(frozenNow.getTime() - 90_000).toISOString(),
  repositories: [
    { id: 43, owner: "acme", name: "api", private: false },
    { id: 42, owner: "acme", name: "web", private: true },
  ],
};

async function visit(page: Page, path: string, heading: string) {
  await page.goto(path);
  await expect(
    page.getByRole("heading", { name: heading, level: 1, exact: true }),
  ).toBeVisible();
}

function rows(page: Page): Locator {
  return page.getByRole("main").locator("[data-row]");
}

async function scrollToTop(target: Locator) {
  await target.evaluate((element) => {
    element.style.scrollMarginTop = "4rem";
    element.scrollIntoView({ block: "start" });
  });
}

const myTasksTabs = [
  {
    path: "assigned",
    label: "Assigned",
    empty: "No open tasks assigned or delegated to you",
  },
  { path: "created", label: "Created", empty: "No tasks you created" },
  {
    path: "subscribed",
    label: "Subscribed",
    empty: "No open tasks you're subscribed to",
  },
  { path: "activity", label: "Activity", empty: "No activity of yours yet" },
] as const;

async function openMyTasksTab(
  page: Page,
  tab: (typeof myTasksTabs)[number],
  path?: string,
) {
  await visit(page, path ?? `/my-tasks/${tab.path}`, "My tasks");
  await expect(
    page
      .getByRole("navigation", { name: "My tasks" })
      .getByRole("link", { name: tab.label }),
  ).toHaveAttribute("aria-current", "page");
}

async function openPopulatedTab(
  page: Page,
  tab: (typeof myTasksTabs)[number],
  path?: string,
) {
  await openMyTasksTab(page, tab, path);
  await expect(rows(page).first()).toBeVisible();
}

const [assignedTab, ...otherTabs] = myTasksTabs;

const home: Screen = {
  id: "my-tasks-assigned",
  title: "My tasks > Assigned, the home page",
  areas: ["shell", "myTasks"],
  viewer: "viewer",
  open: (page) => openPopulatedTab(page, assignedTab, "/"),
};

const populatedMyTasks: Screen[] = otherTabs.map((tab) => ({
  id: `my-tasks-${tab.path}`,
  title: `My tasks > ${tab.label}`,
  areas: ["myTasks"],
  viewer: "viewer",
  open: (page) => openPopulatedTab(page, tab),
}));

const emptyMyTasks: Screen[] = myTasksTabs.map((tab) => ({
  id: `my-tasks-${tab.path}-empty`,
  title: `My tasks > ${tab.label}, empty`,
  areas: ["myTasks"],
  viewer: "newcomer",
  async open(page) {
    await openMyTasksTab(page, tab);
    await expect(page.getByText(tab.empty, { exact: true })).toBeVisible();
  },
}));

async function openProjectList(page: Page, world: World) {
  await visit(page, `/teams/${world.project.key}`, world.project.name);
  await expect(rows(page).first()).toBeVisible();
}

async function openTask(page: Page, world: World) {
  await readAcmeWebFromGitHub(page.context());
  await page.goto(`/tasks/${world.tasks.imagePipeline}`);
  const activity = page.getByRole("region", { name: "Activity" });
  await expect(activity.locator(":scope > ol > li").first()).toBeVisible();
  await expect(
    activity.getByText(world.taskText.reply, { exact: true }),
  ).toBeVisible();
  const trailToggle = page.getByRole("button", { name: "Relay trail" });
  const relayEntry = page
    .getByRole("region", { name: "Relay trail", includeHidden: true })
    .getByRole("listitem", { includeHidden: true })
    .first();
  if ((page.viewportSize()?.width ?? 1024) < 1024) {
    await expect(trailToggle).toHaveAttribute("aria-expanded", "false");
    await expect(relayEntry).toBeAttached();
    await expect(relayEntry).toBeHidden();
  } else {
    await expect(relayEntry).toBeVisible();
  }
  const description = page
    .getByRole("region", { name: "Description" })
    .getByRole("textbox", { name: "Description" });
  await expect(description).toBeEditable();
  await expect(description).toContainText(world.taskText.description);
  await expect(
    page.getByRole("textbox", { name: "Comment", exact: true }),
  ).toBeEditable();
  return {
    activity,
    properties: page.getByRole("button", { name: "Properties" }),
    trailToggle,
  };
}

async function openVisibilityDialog(
  page: Page,
  world: World,
  next: "public" | "private",
) {
  await visit(page, `/teams/${world.project.key}/settings`, "Settings");
  await page.getByRole("button", { name: `Make ${next}`, exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: `Make ${world.project.name} ${next}?`,
  });
  await expect(dialog.getByRole("listitem").first()).toBeVisible();
}

async function showAsPublicTeam(page: Page, world: World) {
  await page.context().route(
    (url) => url.pathname === "/api/v1/projects",
    async (route) => {
      const response = await fetchFromItsOwnAddress(route, page.context());
      const teams: { data: Project[] } = await response.json();
      const data = teams.data.map((team) =>
        team.key === world.project.key
          ? { ...team, visibility: "public" }
          : team,
      );
      await route.fulfill({ response, json: { ...teams, data } });
    },
  );
  await page.context().route(
    (url) => url.pathname === `/api/v1/projects/${world.project.key}/members`,
    async (route) => {
      const response = await fetchFromItsOwnAddress(route, page.context());
      const members: { data: ListedProjectMember[] } = await response.json();
      const data = members.data.filter(
        ({ actor }) =>
          actor.kind === "agent" || actor.handle === personas.viewer.handle,
      );
      await route.fulfill({ response, json: { ...members, data } });
    },
  );
}

async function openCommandMenu(page: Page, world: World) {
  await openTask(page, world);
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await expect(menu.getByRole("combobox")).toBeFocused();
  return menu;
}

async function openComposer(page: Page, world: World) {
  await openProjectList(page, world);
  await page.getByRole("button", { name: "New task", exact: true }).click();
  const composer = page.getByRole("dialog", { name: "New task" });
  await expect(composer.getByRole("textbox", { name: "Title" })).toBeFocused();
  await expect(
    composer.getByRole("textbox", { name: "Description" }),
  ).toBeEditable();
  for (const field of ["Status", "Priority", "Assignee"] as const) {
    await expect(propertyChip(composer, field)).toBeEnabled();
  }
  return composer;
}

async function openSecurityAndAccess(page: Page) {
  await visit(page, "/settings/account/security", "Security & access");
  await expect(
    page
      .getByRole("list", { name: "Sign-in methods" })
      .getByRole("listitem")
      .first(),
  ).toBeVisible();
}

async function openApiKeys(page: Page): Promise<Locator> {
  await visit(page, "/settings/account/api-keys", "API keys");
  const keys = page.getByRole("region", { name: "API keys" });
  await expect(keys.getByRole("row").nth(1)).toBeVisible();
  return keys;
}

const keyPrefixes = {
  count: 1,
  locate: (page: Page) =>
    page.getByRole("region", { name: "API keys" }).locator("code"),
};

async function openSettingsDrawer(page: Page) {
  await visit(page, "/settings/account/notifications", "Notifications");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(
    page
      .getByRole("dialog", { name: "Settings" })
      .getByRole("navigation", { name: "Settings" }),
  ).toBeVisible();
}

export const screens: readonly Screen[] = [
  home,
  {
    id: "inbox",
    title: "Inbox with read and unread notifications",
    areas: ["shell"],
    viewer: "viewer",
    async open(page) {
      await visit(page, "/inbox", "Inbox");
      await expect(
        page
          .getByRole("list", { name: "Notifications" })
          .getByRole("link")
          .first(),
      ).toBeVisible();
    },
  },
  {
    id: "navigation-drawer",
    title: "Navigation drawer open",
    areas: ["shell"],
    viewer: "viewer",
    onlyBelowWidth: 768,
    async open(page) {
      await visit(page, "/my-tasks/assigned", "My tasks");
      await page.getByRole("button", { name: "Open navigation" }).click();
      await expect(
        page.getByRole("dialog").getByRole("navigation", { name: "Main" }),
      ).toBeVisible();
    },
  },
  {
    id: "outcomes-list",
    title: "Projects list",
    areas: ["shell"],
    viewer: "viewer",
    async open(page, world) {
      await visit(page, "/projects", "Projects");
      await expect(
        page.getByRole("link", { name: world.outcome.name }),
      ).toBeVisible();
    },
  },
  {
    id: "outcome-detail",
    title: "Project detail",
    areas: ["listAndBoard"],
    viewer: "viewer",
    async open(page, world) {
      await page.goto(`/project/${world.outcome.id}`);
      await expect(page.getByLabel("Project name")).toHaveValue(
        world.outcome.name,
      );
    },
  },
  {
    id: "outcome-create",
    title: "Create project",
    areas: ["composeAndCommands"],
    viewer: "viewer",
    async open(page) {
      await visit(page, "/projects", "Projects");
      await page
        .getByRole("button", { name: "Create project" })
        .first()
        .click();
      await expect(
        page.getByRole("dialog", { name: "Create project" }),
      ).toBeVisible();
    },
  },
  ...populatedMyTasks,
  ...emptyMyTasks,
  {
    id: "project-list",
    title: "Team list grouped by status",
    areas: ["listAndBoard"],
    viewer: "viewer",
    open: openProjectList,
  },
  {
    id: "project-board",
    title: "Team board",
    areas: ["listAndBoard"],
    viewer: "viewer",
    async open(page, world) {
      await visit(
        page,
        `/teams/${world.project.key}?view=board`,
        world.project.name,
      );
      await expect(
        page.getByRole("region", { name: "Board" }).getByRole("link").first(),
      ).toBeVisible();
    },
  },
  {
    id: "project-empty",
    title: "Empty team",
    areas: ["listAndBoard"],
    viewer: "viewer",
    async open(page, world) {
      await visit(
        page,
        `/teams/${world.emptyProject.key}`,
        world.emptyProject.name,
      );
      await expect(page.getByText("No tasks yet")).toBeVisible();
    },
  },
  {
    id: "project-display-menu",
    title: "Team list with the Display menu open",
    areas: ["listAndBoard"],
    viewer: "viewer",
    async open(page, world) {
      await openProjectList(page, world);
      await page.getByRole("button", { name: "Display options" }).click();
      await expect(
        page.getByRole("menu", { name: "Display options" }),
      ).toBeVisible();
    },
  },
  {
    id: "task-detail",
    title: "Task detail with Properties and Relay trail",
    areas: ["taskDetail"],
    viewer: "viewer",
    async open(page, world) {
      await openTask(page, world);
    },
  },
  {
    id: "task-detail-activity",
    title: "Task detail scrolled to its mixed Activity",
    areas: ["taskDetail"],
    viewer: "viewer",
    async open(page, world) {
      const { activity } = await openTask(page, world);
      await scrollToTop(activity);
    },
  },
  {
    id: "task-detail-properties-collapsed",
    title: "Task detail with the Properties section collapsed",
    areas: ["taskDetail"],
    viewer: "viewer",
    onlyBelowWidth: 1024,
    async open(page, world) {
      const { properties } = await openTask(page, world);
      await expect(properties).toHaveAttribute("aria-expanded", "false");
      await scrollToTop(properties);
    },
  },
  {
    id: "task-detail-properties-expanded",
    title: "Task detail with the Properties section expanded",
    areas: ["taskDetail"],
    viewer: "viewer",
    onlyBelowWidth: 1024,
    async open(page, world) {
      const { properties, trailToggle } = await openTask(page, world);
      await properties.click();
      await expect(properties).toHaveAttribute("aria-expanded", "true");
      await expect(trailToggle).toHaveAttribute("aria-expanded", "false");
      await scrollToTop(properties);
    },
  },
  {
    id: "composer",
    title: "New task composer open",
    areas: ["composeAndCommands"],
    viewer: "viewer",
    async open(page, world) {
      await openComposer(page, world);
    },
  },
  {
    id: "composer-validation",
    title: "New task composer showing a validation error",
    areas: ["composeAndCommands"],
    viewer: "viewer",
    async open(page, world) {
      const composer = await openComposer(page, world);
      await composer.getByRole("button", { name: "Create task" }).click();
      await expect(composer.getByText("Enter a title.")).toBeVisible();
      await expect(
        composer.getByRole("textbox", { name: "Title" }),
      ).toBeFocused();
    },
  },
  {
    id: "command-menu",
    title: "Command menu open on a task",
    areas: ["composeAndCommands"],
    viewer: "viewer",
    async open(page, world) {
      const menu = await openCommandMenu(page, world);
      await expect(
        menu
          .getByRole("group", { name: "Navigate" })
          .getByRole("option")
          .first(),
      ).toBeVisible();
    },
  },
  {
    id: "command-menu-tasks",
    title: "Command menu listing tasks that match a search",
    areas: ["composeAndCommands"],
    viewer: "viewer",
    async open(page, world) {
      const menu = await openCommandMenu(page, world);
      await menu.getByRole("combobox").fill("images");
      await expect(
        menu.getByRole("group", { name: "Tasks" }).getByRole("option").first(),
      ).toBeVisible();
      await expect(menu.getByText("Searching tasks…")).toHaveCount(0);
    },
  },
  {
    id: "command-menu-no-results",
    title: "Command menu with a search that matches nothing",
    areas: ["composeAndCommands"],
    viewer: "viewer",
    async open(page, world) {
      const menu = await openCommandMenu(page, world);
      await menu.getByRole("combobox").fill("zebra crossing");
      await expect(menu.getByText("No results")).toBeVisible();
    },
  },
  {
    id: "settings-preferences",
    title: "Settings > Preferences",
    areas: ["settings"],
    viewer: "viewer",
    async open(page) {
      await visit(page, "/settings/account/preferences", "Preferences");
    },
  },
  {
    id: "settings-notifications",
    title: "Settings > Notifications",
    areas: ["settings"],
    viewer: "viewer",
    async open(page) {
      await visit(page, "/settings/account/notifications", "Notifications");
    },
  },
  {
    id: "settings-security-and-access",
    title:
      "Settings > Security & access with its sign-in methods and an authorized application not yet used",
    areas: ["settings"],
    viewer: "viewer",
    async open(page) {
      await openSecurityAndAccess(page);
      await expect(
        page
          .getByRole("region", { name: "Authorized applications" })
          .getByText("Not yet", { exact: true }),
      ).toBeVisible();
    },
  },
  {
    id: "settings-api-keys",
    title: "Settings > API keys scrolled to a personal API key",
    areas: ["settings"],
    viewer: "viewer",
    async open(page) {
      const keys = await openApiKeys(page);
      await scrollToTop(keys.getByRole("table"));
    },
    masked: keyPrefixes,
  },
  {
    id: "settings-workspace",
    title: "Administration > Workspace as a workspace owner",
    areas: ["settings"],
    viewer: "viewer",
    async open(page) {
      await visit(page, "/settings/admin/workspace", "Workspace");
    },
  },
  {
    id: "settings-github",
    title: "Administration > GitHub before a connection",
    areas: ["settings"],
    viewer: "viewer",
    async open(page) {
      await visit(page, "/settings/admin/github", "GitHub");
      await expect(
        page.getByRole("button", { name: "Create GitHub App" }),
      ).toBeVisible();
    },
  },
  {
    id: "settings-github-connected",
    title: "Administration > GitHub with an installed app",
    areas: ["settings"],
    viewer: "viewer",
    async open(page) {
      await page.route("**/api/v1/admin/github/connection", (route) =>
        route.fulfill({ json: connectedGitHub }),
      );
      await visit(page, "/settings/admin/github", "GitHub");
      await expect(
        page.getByRole("list", { name: "Repositories" }),
      ).toBeVisible();
    },
  },
  {
    id: "settings-project",
    title: "Team settings",
    areas: ["settings"],
    viewer: "viewer",
    async open(page, world) {
      await visit(page, `/teams/${world.project.key}/settings`, "Settings");
      await expect(
        page.getByRole("region", { name: "Name and key" }),
      ).toBeVisible();
    },
  },
  {
    id: "team-create",
    title: "Create team",
    areas: ["composeAndCommands"],
    viewer: "viewer",
    async open(page) {
      await visit(page, "/teams", "Teams");
      await page.keyboard.press("Control+k");
      await page.getByRole("option", { name: "Create team" }).click();
      await expect(
        page
          .getByRole("dialog", { name: "Create team" })
          .getByRole("radio", { name: "Public" }),
      ).toBeChecked();
    },
  },
  {
    id: "settings-project-make-public",
    title: "Team settings with the question before a team becomes public",
    areas: ["settings"],
    viewer: "viewer",
    open: (page, world) => openVisibilityDialog(page, world, "public"),
  },
  {
    id: "settings-project-make-private",
    title: "Team settings with the question before a team becomes private",
    areas: ["settings"],
    viewer: "viewer",
    async open(page, world) {
      await showAsPublicTeam(page, world);
      await openVisibilityDialog(page, world, "private");
      await expect(
        page.getByRole("button", { name: /^Add as member: / }).first(),
      ).toBeVisible();
    },
  },
  {
    id: "settings-project-webhooks",
    title: "Team settings scrolled to Webhooks",
    areas: ["settings"],
    viewer: "viewer",
    async open(page, world) {
      await visit(page, `/teams/${world.project.key}/settings`, "Settings");
      const webhooks = page.getByRole("region", { name: "Webhooks" });
      await expect(webhooks.getByRole("listitem").first()).toBeVisible();
      await scrollToTop(webhooks);
    },
  },
  {
    id: "settings-member",
    title: "Settings > Notifications as a member, without Administration",
    areas: ["settings"],
    viewer: "member",
    async open(page) {
      await visit(page, "/settings/account/notifications", "Notifications");
    },
  },
  {
    id: "settings-drawer-admin",
    title: "Settings navigation drawer as a workspace owner",
    areas: ["settings"],
    viewer: "viewer",
    onlyBelowWidth: 768,
    open: openSettingsDrawer,
  },
  {
    id: "settings-drawer-member",
    title: "Settings navigation drawer as a member",
    areas: ["settings"],
    viewer: "member",
    onlyBelowWidth: 768,
    open: openSettingsDrawer,
  },
  {
    id: "sign-in",
    title: "Sign-in page",
    areas: ["signIn"],
    viewer: "signedOut",
    async open(page) {
      await page.goto("/sign-in");
      await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    },
  },
  {
    id: "sign-in-again",
    title: "Sign in again, over a new task that was not created",
    areas: ["signIn"],
    viewer: "viewer",
    async open(page, world) {
      const composer = await openComposer(page, world);
      await composer
        .getByRole("textbox", { name: "Title" })
        .fill("Oil the hinge");
      await page.context().clearCookies();
      await composer.getByRole("button", { name: "Create task" }).click();
      await expect(
        page
          .getByRole("dialog", { name: "Sign in again" })
          .getByLabel("Password"),
      ).toBeFocused();
    },
  },
];
