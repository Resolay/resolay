import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  listNotificationsRoute,
  listProjectsRoute,
  type Project,
  setupRoute,
} from "@resolay/schema";
import { type Client, createClient } from "@resolay/sdk";
import {
  activeFocusStop,
  expectFocusShown,
  type FocusKey,
  type FocusStop,
  moveFocusTo,
  tabbableControls,
  tabPressAfter,
  tabPressesSeen,
} from "./acceptance/keyboard.ts";
import {
  type Account,
  openPageAs,
  type Screen,
  screens,
  signedInState,
  sizes,
  type Visitor,
} from "./acceptance/screens.ts";
import {
  personas,
  seedAcceptanceWorld,
  type World,
} from "./acceptance/world.ts";
import { admin, setupToken, workspaceName } from "./instance.ts";
import { type OwnedInstance, ownInstance } from "./owned-instance.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { claimPort, type Instance, startInstance } from "./start-instance.ts";
import { test as base, expect, type Locator, type Page } from "./test.ts";

type TabScope = { kind: "page" } | { kind: "dialog"; name: string };

type Walk = {
  stops: FocusStop[];
  ended:
    | "left the page"
    | "came back to where it started"
    | "left nothing focused after the page cancelled the key"
    | "left nothing focused after a key the page hid from the check";
};

function path(stops: FocusStop[]): string[] {
  return stops.map(({ id, element }) => `${id} ${element}`);
}

class KeyboardOnly {
  readonly screen: Locator;
  readonly #page: Page;

  constructor(page: Page) {
    this.#page = page;
    this.screen = page.locator(":root");
  }

  press(key: string): Promise<void> {
    return this.#page.keyboard.press(key);
  }

  type(text: string): Promise<void> {
    return this.#page.keyboard.type(text);
  }

  async back(): Promise<void> {
    await this.#page.goBack();
  }

  expectAt(url: string | RegExp): Promise<void> {
    return expect(this.#page).toHaveURL(url);
  }

  async expectOn(url: string, heading: string): Promise<void> {
    await this.expectAt(url);
    await expect(
      this.screen.getByRole("heading", {
        name: heading,
        level: 1,
        exact: true,
      }),
    ).toBeVisible();
  }

  async focusFirstRow(): Promise<Locator> {
    const row = this.screen.getByRole("main").locator("a[data-row]").first();
    await expect(row).toBeVisible();
    await this.press("j");
    await this.expectFocusOn(row);
    return row;
  }

  expectFocusOn(target: Locator): Promise<void> {
    return expectFocusShown(this.#page, target);
  }

  tabTo(target: Locator): Promise<void> {
    return moveFocusTo(this.#page, "Tab", target);
  }

  tabBackTo(target: Locator): Promise<void> {
    return moveFocusTo(this.#page, "Shift+Tab", target);
  }

  stepTo(key: FocusKey, target: Locator): Promise<void> {
    return moveFocusTo(this.#page, key, target);
  }

  async tabThrough(targets: Locator[]): Promise<void> {
    for (const target of targets) {
      await this.press("Tab");
      await this.expectFocusOn(target);
    }
  }

  async expectTabOrder(scope: TabScope): Promise<void> {
    const within = scope.kind === "page" ? "body" : '[role="dialog"]';
    const where = scope.kind === "page" ? null : scope.name;
    const ending: Walk["ended"] =
      scope.kind === "page" ? "left the page" : "came back to where it started";
    const endsRight = (key: "Tab" | "Shift+Tab") =>
      scope.kind === "page"
        ? `${key} moves out of the page past its ${key === "Tab" ? "last" : "first"} control`
        : `${key} cycles inside ${where}`;
    const controls = await tabbableControls(this.#page, within);
    const limit = 2 * controls.length + 4;
    const forward = await this.#walk("Tab", limit);
    expect(forward.ended, endsRight("Tab")).toBe(ending);
    expect(
      forward.stops
        .filter(({ dialog }) => dialog !== where)
        .map(({ element }) => element),
      scope.kind === "page"
        ? "stops inside a dialog"
        : `stops outside ${where}`,
    ).toEqual([]);
    expect(
      (await tabbableControls(this.#page, within))
        .filter(({ visited }) => !visited)
        .map(({ element }) => element),
      `controls Tab never reached; it went ${path(forward.stops).join(", ")}`,
    ).toEqual([]);
    expect(
      forward.stops.flatMap(({ missingIndicator }) => missingIndicator ?? []),
      "focus stops without a visible focus indicator",
    ).toEqual([]);
    const backward = await this.#walk("Shift+Tab", limit);
    expect(backward.ended, endsRight("Shift+Tab")).toBe(ending);
    expect(
      backward.stops.flatMap(({ missingIndicator }) => missingIndicator ?? []),
      "focus stops that Shift+Tab reaches without a visible focus indicator",
    ).toEqual([]);
    const [start, ...rest] = forward.stops;
    const reversed =
      scope.kind === "page"
        ? [...forward.stops].reverse()
        : [...(start === undefined ? [] : [start]), ...rest.reverse()];
    expect(
      backward.stops.map(({ id }) => id),
      `Shift+Tab visits the same stops in reverse: it went ${path(backward.stops).join(", ")} where Tab went ${path(reversed).join(", ")}`,
    ).toEqual(reversed.map(({ id }) => id));
  }

  async #walk(key: "Tab" | "Shift+Tab", limit: number): Promise<Walk> {
    const start = await activeFocusStop(this.#page);
    const stops = start.id === null ? [] : [start];
    for (let press = 0; press < limit; press++) {
      const seen = await this.#page.evaluate(tabPressesSeen);
      await this.press(key);
      const stop = await activeFocusStop(this.#page);
      if (stop.id === null) {
        const boundary = await this.#page.evaluate(tabPressAfter, seen);
        return {
          stops,
          ended:
            boundary === "done"
              ? "left the page"
              : boundary === "cancelled"
                ? "left nothing focused after the page cancelled the key"
                : "left nothing focused after a key the page hid from the check",
        };
      }
      if (stop.id === stops[0]?.id) {
        return { stops, ended: "came back to where it started" };
      }
      expect(
        stops.map(({ id }) => id),
        `${key} reached ${stop.element} a second time before leaving: ${path(stops).join(", ")}`,
      ).not.toContain(stop.id);
      stops.push(stop);
    }
    throw new Error(
      `${key} pressed ${limit} times never left the page or came back to where it started: ${path(stops).join(", ")}`,
    );
  }
}

type Size = "desktop" | "narrow";

type Start = { size?: Size } & (
  | { at: string; as?: Visitor }
  | { screen: Screen }
);

function sizeOf(id: Size) {
  const size = sizes.find((each) => each.id === id);
  if (size === undefined) throw new Error(`No size ${id}`);
  return size;
}

function recordNonKeyboardInput() {
  const seen: string[] = [];
  let keyDown = false;
  Object.assign(window, { nonKeyboardInput: seen });
  for (const type of ["pointerdown", "mousedown", "touchstart", "wheel"]) {
    addEventListener(
      type,
      (event) => {
        if (event.isTrusted) seen.push(type);
      },
      { capture: true },
    );
  }
  addEventListener(
    "keydown",
    () => {
      keyDown = true;
    },
    { capture: true },
  );
  addEventListener(
    "keyup",
    () => {
      keyDown = false;
    },
    { capture: true },
  );
  addEventListener(
    "beforeinput",
    (event) => {
      if (!keyDown) seen.push(`${event.inputType} without a key press`);
    },
    { capture: true },
  );
}

let world: World;

const test = base.extend<{
  openByKeyboard: (start: Start) => Promise<KeyboardOnly>;
}>({
  openByKeyboard: async ({ browser }, use) => {
    const opened: Page[] = [];
    try {
      await use(async (start) => {
        const { page } = await openPageAs(
          browser,
          { ...sizeOf(start.size ?? "desktop"), colorScheme: "light" },
          "screen" in start ? start.screen.viewer : (start.as ?? "viewer"),
        );
        opened.push(page);
        await page.addInitScript(recordNonKeyboardInput);
        if ("screen" in start) await start.screen.open(page, world);
        else await page.goto(start.at);
        return new KeyboardOnly(page);
      });
      for (const page of opened) {
        expect(
          await page.evaluate<string[]>("window.nonKeyboardInput"),
          "input that did not come from the keyboard",
        ).toEqual([]);
      }
    } finally {
      for (const page of opened) await page.context().close();
    }
  },
});

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  world = await seedAcceptanceWorld(browser);
});

function suffix() {
  return randomBytes(3).toString("hex").toUpperCase();
}

async function drillProject(): Promise<{
  admin: Client;
  project: Project;
  driller: Reader;
}> {
  const { api } = await workspace();
  const key = `K${suffix()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Drills ${key}` },
  });
  return { admin: api, project, driller: await newReader(api, project) };
}

async function notificationsForADriller(
  count: number,
): Promise<{ driller: Reader; titles: string[] }> {
  const { admin, project, driller } = await drillProject();
  const titles: string[] = [];
  for (let index = 0; index < count; index++) {
    const title = `Check the gutter ${index + 1} ${suffix()}`;
    await admin.request(createTaskRoute, {
      body: { projectId: project.id, title, assigneeId: driller.user.id },
    });
    titles.push(title);
  }
  await expect
    .poll(
      async () =>
        (
          await driller.api.requestAll(listNotificationsRoute, {
            query: { limit: 200 },
          })
        )
          .map(({ task }) => task.title)
          .filter((title) => titles.includes(title)).length,
      { timeout: 15_000 },
    )
    .toBe(count);
  return { driller, titles };
}

type WorkspaceOfItsOwn = {
  admin: Account;
  onlyTeam: Project;
};

async function startInstanceOnAPortOfItsOwn(): Promise<Instance> {
  const port = await claimPort(0);
  const publicUrl = new URL(`http://127.0.0.1:${port}`);
  return startInstance({ port, publicUrl, setupToken });
}

async function setUpWorkspaceOfItsOwn(
  { listenUrl: base }: Instance,
  signal: AbortSignal,
): Promise<WorkspaceOfItsOwn> {
  let session = "";
  await createClient({
    baseUrl: base.origin,
    headers: { origin: base.origin },
    fetch: async (...request) => {
      const response = await fetch(...request);
      session = response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";", 1)[0])
        .join("; ");
      return response;
    },
  }).request(setupRoute, {
    body: { token: setupToken, workspaceName, admin },
    signal,
  });
  const teams = await createClient({
    baseUrl: base.origin,
    headers: { cookie: session },
  }).requestAll(listProjectsRoute, { signal });
  const [onlyTeam] = teams;
  if (onlyTeam === undefined || teams.length !== 1) {
    throw new Error(`Setup creates one team, not ${teams.length}`);
  }
  return { admin: { ...admin, origin: base.origin }, onlyTeam };
}

function screenOf(id: string): Screen {
  const screen = screens.find((each) => each.id === id);
  if (screen === undefined) throw new Error(`No screen ${id}`);
  return screen;
}

test("signing in takes only keys: Tab reaches Email, the address is typed, Tab reaches Password, the passphrase is typed, and Enter lands on My tasks", async ({
  openByKeyboard,
}) => {
  const keys = await openByKeyboard({ as: "signedOut", at: "/sign-in" });
  await keys.tabTo(keys.screen.getByLabel("Email", { exact: true }));
  await keys.type(personas.viewer.email);
  await keys.tabTo(keys.screen.getByLabel("Password", { exact: true }));
  await keys.type(personas.viewer.password);
  await keys.press("Enter");
  await keys.expectOn("/my-tasks/assigned", "My tasks");
});

test("Tab reaches Inbox, My tasks and a project in the sidebar, Enter opens each, the opened page's link is marked current, and focus stays on it", async ({
  openByKeyboard,
}) => {
  const keys = await openByKeyboard({ at: "/my-tasks/assigned" });
  const nav = keys.screen.getByRole("navigation", { name: "Main" });
  const pages = [
    {
      link: nav.getByRole("link", { name: /^Inbox/ }),
      url: "/inbox",
      heading: "Inbox",
    },
    {
      link: nav.getByRole("link", { name: "My tasks", exact: true }),
      url: "/my-tasks/assigned",
      heading: "My tasks",
    },
    {
      link: nav.getByRole("link", { name: world.project.name, exact: true }),
      url: `/teams/${world.project.key}`,
      heading: world.project.name,
    },
  ];
  for (const { link, url, heading } of pages) {
    await keys.tabTo(link);
    await keys.press("Enter");
    await keys.expectOn(url, heading);
    await expect(link).toHaveAttribute("aria-current", "page");
    await keys.expectFocusOn(link);
  }
});

test("Tab reaches the My tasks tabs from the top of the page, Enter opens Created, Subscribed and Activity in turn, Shift+Tab goes back to Assigned, and focus stays on each opened tab", async ({
  openByKeyboard,
}) => {
  const keys = await openByKeyboard({ at: "/my-tasks/assigned" });
  const tabs = keys.screen.getByRole("navigation", { name: "My tasks" });
  const open = async (label: string, url: string) => {
    const tab = tabs.getByRole("link", { name: label, exact: true });
    await keys.press("Enter");
    await keys.expectAt(url);
    await expect(tab).toHaveAttribute("aria-current", "page");
    await keys.expectFocusOn(tab);
  };
  for (const [label, url] of [
    ["Created", "/my-tasks/created"],
    ["Subscribed", "/my-tasks/subscribed"],
    ["Activity", "/my-tasks/activity"],
  ] as const) {
    await keys.tabTo(tabs.getByRole("link", { name: label, exact: true }));
    await open(label, url);
  }
  await keys.tabBackTo(
    tabs.getByRole("link", { name: "Assigned", exact: true }),
  );
  await open("Assigned", "/my-tasks/assigned");
});

test("J and K and the arrow keys move between rows on My tasks and on a project list, Enter opens the focused row, and Back returns focus to it", async ({
  openByKeyboard,
}) => {
  const keys = await openByKeyboard({ at: "/my-tasks/assigned" });
  const main = keys.screen.getByRole("main");
  const rows = main.locator("a[data-row]");

  async function moveOpenAndComeBack(listUrl: string, heading: string) {
    await keys.expectOn(listUrl, heading);
    await expect(rows.nth(2)).toBeVisible();
    for (const [key, row] of [
      ["j", 0],
      ["j", 1],
      ["k", 0],
      ["ArrowDown", 1],
      ["ArrowDown", 2],
      ["ArrowUp", 1],
    ] as const) {
      await keys.press(key);
      await keys.expectFocusOn(rows.nth(row));
    }
    const opened = await rows.nth(1).getAttribute("href");
    if (opened === null) throw new Error("A row links to its task");
    await keys.press("Enter");
    await keys.expectAt(opened);
    await keys.back();
    await keys.expectAt(listUrl);
    await keys.expectFocusOn(main.locator(`a[data-row][href="${opened}"]`));
  }

  await moveOpenAndComeBack("/my-tasks/assigned", "My tasks");
  const project = keys.screen
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: world.project.name, exact: true });
  await keys.tabBackTo(project);
  await keys.press("Enter");
  await moveOpenAndComeBack(`/teams/${world.project.key}`, world.project.name);
});

test("below 768 pixels the navigation drawer opens from the keyboard, Tab and Shift+Tab cycle inside it, Escape closes it onto its trigger, and Enter on a page closes it and opens that page", async ({
  openByKeyboard,
}) => {
  const keys = await openByKeyboard({
    size: "narrow",
    at: "/my-tasks/assigned",
  });
  const trigger = keys.screen.getByRole("button", { name: "Open navigation" });
  await keys.tabTo(trigger);
  await keys.press("Enter");
  const drawer = keys.screen.getByRole("dialog", { name: workspaceName });
  await expect(drawer.getByRole("navigation", { name: "Main" })).toBeVisible();
  await keys.expectTabOrder({ kind: "dialog", name: workspaceName });
  await keys.press("Escape");
  await expect(drawer).toHaveCount(0);
  await keys.expectFocusOn(trigger);

  await keys.press("Enter");
  const inbox = drawer.getByRole("link", { name: /^Inbox/ });
  await keys.tabTo(inbox);
  await keys.press("Enter");
  await expect(drawer).toHaveCount(0);
  await keys.expectOn("/inbox", "Inbox");
  await expect(trigger).not.toBeFocused();
});

test("Tab reaches Task actions, Enter opens the menu, ArrowDown reaches Move to team, Enter opens the dialog, and Escape returns focus to Task actions", async ({
  openByKeyboard,
}) => {
  const identifier = world.tasks.imagePipeline;
  const keys = await openByKeyboard({
    size: "narrow",
    at: `/tasks/${identifier}`,
  });
  const trigger = keys.screen.getByRole("button", { name: "Task actions" });
  await keys.tabTo(trigger);
  await keys.press("Enter");
  const menu = keys.screen.getByRole("menu", { name: "Task actions" });
  await expect(menu).toBeVisible();
  await keys.press("ArrowDown");
  await keys.expectFocusOn(
    menu.getByRole("menuitem", { name: "Move to team…" }),
  );
  await keys.press("Enter");
  const dialog = keys.screen.getByRole("dialog", {
    name: `Move ${identifier}`,
  });
  await expect(dialog).toBeVisible();
  await keys.expectFocusOn(dialog.getByRole("combobox", { name: "Team" }));
  await keys.press("Escape");
  await expect(dialog).toBeHidden();
  await keys.expectFocusOn(trigger);
});

test("below 1024 pixels Tab reaches the Properties and Relay trail toggles, each toggle identifies its region, Enter opens it, and Space closes it", async ({
  openByKeyboard,
}) => {
  const keys = await openByKeyboard({
    size: "narrow",
    at: `/tasks/${world.tasks.imagePipeline}`,
  });
  const toggle = keys.screen.getByRole("button", { name: "Properties" });
  const properties = keys.screen.getByRole("region", {
    name: "Properties",
    includeHidden: true,
  });
  const trailToggle = keys.screen.getByRole("button", { name: "Relay trail" });
  const trail = keys.screen.getByRole("region", {
    name: "Relay trail",
    includeHidden: true,
  });
  for (const [disclosure, region] of [
    [toggle, properties],
    [trailToggle, trail],
  ] as const) {
    const controls = await disclosure.getAttribute("aria-controls");
    expect(controls).toEqual(expect.stringMatching(/^\S+$/));
    await expect.poll(() => region.getAttribute("id")).toBe(controls);
  }

  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await keys.tabTo(toggle);
  await keys.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await keys.expectFocusOn(toggle);
  await keys.tabTo(properties.getByRole("button", { name: /^Status: / }));
  await keys.tabBackTo(toggle);
  await keys.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(properties).toBeHidden();
  await keys.expectFocusOn(toggle);

  const entry = trail.getByRole("listitem", { includeHidden: true }).first();
  await expect(trailToggle).toHaveAttribute("aria-expanded", "false");
  await expect(entry).toBeAttached();
  await expect(entry).toBeHidden();
  await keys.tabThrough([trailToggle]);
  await keys.press("Enter");
  await expect(trailToggle).toHaveAttribute("aria-expanded", "true");
  await expect(entry).toBeVisible();
  await keys.expectFocusOn(trailToggle);
  await keys.press("Space");
  await expect(trailToggle).toHaveAttribute("aria-expanded", "false");
  await expect(entry).toBeHidden();
  await keys.expectFocusOn(trailToggle);
});

test("Tab from the comment link popover to Comment closes it, and Escape keeps focus on Comment", async ({
  openByKeyboard,
}) => {
  const keys = await openByKeyboard({
    at: `/tasks/${world.tasks.imagePipeline}`,
  });
  const editor = keys.screen.getByRole("textbox", {
    name: "Comment",
    exact: true,
  });
  const submit = keys.screen.getByRole("button", {
    name: "Comment",
    exact: true,
  });
  const link = keys.screen.getByRole("textbox", { name: "Link", exact: true });

  await keys.tabTo(editor);
  await keys.type("The revised notes are ready.");
  await keys.press("ControlOrMeta+A");
  await keys.press("ControlOrMeta+K");
  await keys.expectFocusOn(link);
  await keys.tabThrough([
    keys.screen.getByRole("button", { name: "Apply", exact: true }),
    keys.screen.getByRole("button", { name: "Remove link" }),
    submit,
  ]);
  await expect(link).toBeHidden();
  await keys.press("Escape");
  await keys.expectFocusOn(submit);
});

test("C on a focused row opens New task with the title focused, Tab moves through Description, Status, Priority, Assignee, Project, Discard, Cancel and Create task, and Enter on Create task creates the task, opens it and focuses its title", async ({
  openByKeyboard,
}) => {
  const { project, driller } = await drillProject();
  await driller.api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Sort the seed packets ${suffix()}` },
  });
  const keys = await openByKeyboard({
    as: driller.credentials,
    at: `/teams/${project.key}`,
  });
  await keys.focusFirstRow();
  await keys.press("c");
  const composer = keys.screen.getByRole("dialog", { name: "New task" });
  await keys.expectFocusOn(composer.getByRole("textbox", { name: "Title" }));
  await expect(composer.getByLabel("Status", { exact: true })).toBeEnabled();
  await expect(
    composer.getByRole("textbox", { name: "Description" }),
  ).toBeVisible();
  const title = `Label the seed trays ${suffix()}`;
  const projectField = composer.getByLabel("Project", { exact: true });
  await expect(projectField).toBeEnabled();
  await expect(
    composer.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await keys.type(title);
  await keys.tabThrough([
    composer.getByRole("textbox", { name: "Description" }),
    composer.getByLabel("Status", { exact: true }),
    composer.getByLabel("Priority", { exact: true }),
    composer.getByLabel("Assignee", { exact: true }),
    projectField,
    composer.getByRole("button", { name: "Discard" }),
    composer.getByRole("button", { name: "Cancel" }),
    composer.getByRole("button", { name: "Create task" }),
  ]);
  await expect(projectField).toBeInViewport();
  await keys.press("Enter");
  await keys.expectAt(`/tasks/${project.key}-2`);
  await keys.expectFocusOn(
    keys.screen.getByRole("heading", { level: 1, name: title, exact: true }),
  );
});

test("in New task Tab and Shift+Tab cycle inside the dialog; Escape closes it onto the row it was opened from, C brings back the typed title, and Discard by keyboard forgets it", async ({
  openByKeyboard,
}) => {
  const keys = await openByKeyboard({ at: `/teams/${world.project.key}` });
  const row = await keys.focusFirstRow();

  await keys.press("c");
  const composer = keys.screen.getByRole("dialog", { name: "New task" });
  const title = composer.getByRole("textbox", { name: "Title" });
  await keys.expectFocusOn(title);
  await expect(composer.getByLabel("Status", { exact: true })).toBeEnabled();
  await expect(
    composer.getByRole("textbox", { name: "Description" }),
  ).toBeVisible();
  await keys.expectTabOrder({ kind: "dialog", name: "New task" });
  const draft = `Sketch the footer ${suffix()}`;
  await keys.type(draft);
  await keys.press("Escape");
  await expect(composer).toHaveCount(0);
  await keys.expectFocusOn(row);

  await keys.press("c");
  await expect(title).toHaveValue(draft);
  await keys.tabTo(composer.getByRole("button", { name: "Discard" }));
  await keys.press("Enter");
  await expect(composer).toHaveCount(0);
  await keys.expectFocusOn(row);

  await keys.press("c");
  await expect(title).toHaveValue("");
  await keys.press("Escape");
  await expect(composer).toHaveCount(0);
  await keys.expectFocusOn(row);
});

test("Ctrl+K and Meta+K open the command menu with the search focused, Tab and Shift+Tab stay inside it, Escape returns focus to the row, typing filters it, the arrows move the active command, and Enter runs it and focuses the new page's heading", async ({
  openByKeyboard,
}) => {
  const keys = await openByKeyboard({ at: "/my-tasks/assigned" });
  const row = await keys.focusFirstRow();

  const menu = keys.screen.getByRole("dialog", { name: "Command menu" });
  const search = menu.getByRole("combobox");
  await keys.press("Control+k");
  await keys.expectFocusOn(search);
  await keys.expectTabOrder({ kind: "dialog", name: "Command menu" });
  await keys.press("Escape");
  await expect(menu).toHaveCount(0);
  await keys.expectFocusOn(row);

  await keys.press("Meta+k");
  await keys.expectFocusOn(search);
  await keys.type("go to");
  const active = menu.getByRole("option", { selected: true });
  await expect(active).toHaveText("Go to Inbox");
  await keys.press("ArrowDown");
  await expect(active).toHaveText("Go to My tasks");
  await keys.press("ArrowUp");
  await expect(active).toHaveText("Go to Inbox");
  await keys.press("Enter");
  await keys.expectAt("/inbox");
  await expect(menu).toHaveCount(0);
  await keys.expectFocusOn(
    keys.screen.getByRole("heading", { name: "Inbox", level: 1 }),
  );
});

test("a command or New task that opens a page focuses that page's heading, whether it was opened from its shell button, which keeps focus when Escape dismisses it, or by Ctrl+K or C with nothing focused", async ({
  openByKeyboard,
}) => {
  const { project, driller } = await drillProject();
  const as = driller.credentials;
  const projectPage = `/teams/${project.key}`;
  const taskPage = new RegExp(`/tasks/${project.key}-\\d+$`);
  const heading = (keys: KeyboardOnly, name: string) =>
    keys.screen.getByRole("heading", { level: 1, name, exact: true });
  const nothingFocused = (keys: KeyboardOnly) =>
    expect(keys.screen.locator("body")).toBeFocused();

  const fromButtons = await openByKeyboard({ as, at: "/my-tasks/assigned" });
  const menuButton = fromButtons.screen.getByRole("button", {
    name: "Command menu",
  });
  const menu = fromButtons.screen.getByRole("dialog", { name: "Command menu" });
  await fromButtons.tabTo(menuButton);
  await fromButtons.press("Enter");
  await fromButtons.expectFocusOn(menu.getByRole("combobox"));
  await fromButtons.press("Escape");
  await expect(menu).toHaveCount(0);
  await fromButtons.expectFocusOn(menuButton);
  await fromButtons.press("Enter");
  await fromButtons.type(`go to ${project.name}`);
  await expect(menu.getByRole("option", { selected: true })).toHaveText(
    `Go to ${project.name}`,
  );
  await fromButtons.press("Enter");
  await fromButtons.expectOn(projectPage, project.name);
  await fromButtons.expectFocusOn(heading(fromButtons, project.name));

  const createButton = fromButtons.screen.getByRole("button", {
    name: "Create new task",
  });
  const composer = fromButtons.screen.getByRole("dialog", { name: "New task" });
  await fromButtons.tabBackTo(createButton);
  await fromButtons.press("Enter");
  await fromButtons.expectFocusOn(
    composer.getByRole("textbox", { name: "Title" }),
  );
  await fromButtons.press("Escape");
  await expect(composer).toHaveCount(0);
  await fromButtons.expectFocusOn(createButton);
  await fromButtons.press("Enter");
  const fromButton = `Rinse the seed trays ${suffix()}`;
  await fromButtons.type(fromButton);
  await expect(
    composer.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await fromButtons.press("Enter");
  await fromButtons.expectAt(taskPage);
  await fromButtons.expectFocusOn(heading(fromButtons, fromButton));

  const fromKeys = await openByKeyboard({ as, at: projectPage });
  await expect(heading(fromKeys, project.name)).toBeVisible();
  await nothingFocused(fromKeys);
  await fromKeys.press("Control+k");
  await fromKeys.type("go to inbox");
  await expect(
    fromKeys.screen
      .getByRole("dialog", { name: "Command menu" })
      .getByRole("option", { selected: true }),
  ).toHaveText("Go to Inbox");
  await fromKeys.press("Enter");
  await fromKeys.expectOn("/inbox", "Inbox");
  await fromKeys.expectFocusOn(heading(fromKeys, "Inbox"));

  const fromC = await openByKeyboard({ as, at: projectPage });
  await expect(heading(fromC, project.name)).toBeVisible();
  await nothingFocused(fromC);
  await fromC.press("c");
  await fromC.expectFocusOn(
    fromC.screen
      .getByRole("dialog", { name: "New task" })
      .getByRole("textbox", { name: "Title" }),
  );
  const byShortcut = `Label the seed trays ${suffix()}`;
  await fromC.type(byShortcut);
  await expect(
    fromC.screen
      .getByRole("dialog", { name: "New task" })
      .getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await fromC.press("Enter");
  await fromC.expectAt(taskPage);
  await fromC.expectFocusOn(heading(fromC, byShortcut));
});

test("in the Inbox J reaches the newest notification, U marks it read and unread, H opens Snooze and Enter on 1 hour snoozes it onto the next one, and Backspace archives a notification and focuses its neighbor", async ({
  openByKeyboard,
}) => {
  const {
    driller,
    titles: [, oldest, middle, newest],
  } = await notificationsForADriller(4);
  if (oldest === undefined || middle === undefined || newest === undefined) {
    throw new Error("Four notifications were created");
  }
  const keys = await openByKeyboard({
    as: driller.credentials,
    at: "/inbox",
  });
  const list = keys.screen.getByRole("list", { name: "Notifications" });
  const row = (title: string) => list.getByRole("link", { name: title });
  await expect(row(oldest)).toBeVisible();

  await keys.press("j");
  await keys.expectFocusOn(row(newest));
  await keys.press("u");
  await expect(row(newest)).not.toContainText("Unread");
  await keys.press("u");
  await expect(row(newest)).toContainText("Unread");
  await keys.expectFocusOn(row(newest));

  await keys.press("j");
  await keys.expectFocusOn(row(middle));
  await keys.press("h");
  const snooze = keys.screen.getByRole("dialog", { name: "Snooze until" });
  await keys.tabTo(snooze.getByRole("button", { name: "1 hour" }));
  await keys.press("Enter");
  await expect(snooze).toHaveCount(0);
  await expect(row(middle)).toHaveCount(0);
  await keys.expectFocusOn(row(oldest));

  await keys.press("k");
  await keys.expectFocusOn(row(newest));
  await keys.press("Backspace");
  await expect(row(newest)).toHaveCount(0);
  await keys.expectFocusOn(row(oldest));
  await keys.press("Backspace");
  await expect(row(oldest)).toHaveCount(0);
  await keys.expectFocusOn(list.locator("a[data-row]").first());
});

test.describe("in a workspace of its own with one team", () => {
  let owned: OwnedInstance<WorkspaceOfItsOwn>;

  test.beforeAll(async () => {
    owned = ownInstance(startInstanceOnAPortOfItsOwn, setUpWorkspaceOfItsOwn);
    await owned.ready;
  });

  test.beforeAll(async ({ browser }) => {
    await signedInState(browser, (await owned.ready).admin);
  });

  test.afterAll(() => owned.stop());

  test("Tab and the workspace menu reach Settings, Tab moves through the settings navigation, Enter opens Security & access and a project's settings, and Back to app returns to the page Settings was opened from", async ({
    openByKeyboard,
  }) => {
    const { admin: workspaceAdmin, onlyTeam } = await owned.ready;
    const keys = await openByKeyboard({
      as: workspaceAdmin,
      at: "/my-tasks/assigned",
    });
    await keys.tabTo(
      keys.screen.getByRole("button", { name: workspaceName, exact: true }),
    );
    await keys.press("Enter");
    await keys.stepTo(
      "ArrowDown",
      keys.screen.getByRole("menuitem", { name: "Settings" }),
    );
    await keys.press("Enter");
    await keys.expectAt("/settings/account/notifications");
    const nav = keys.screen.getByRole("navigation", { name: "Settings" });
    await expect(
      nav.getByRole("link", { name: "Workspace", exact: true }),
      "Administration is listed for the workspace admin",
    ).toBeVisible();
    await expect(
      nav
        .getByRole("heading", { name: "Your teams", exact: true })
        .locator("xpath=following-sibling::ul[1]")
        .getByRole("link"),
      "Your teams lists only the team this workspace was set up with",
    ).toHaveCount(1);
    for (const { name, url, heading } of [
      {
        name: "Security & access",
        url: "/settings/account/security",
        heading: "Security & access",
      },
      {
        name: onlyTeam.name,
        url: `/teams/${onlyTeam.key}/settings`,
        heading: "Settings",
      },
    ]) {
      const link = nav.getByRole("link", { name, exact: true });
      await keys.tabTo(link);
      await keys.press("Enter");
      await keys.expectOn(url, heading);
      await expect(link).toHaveAttribute("aria-current", "page");
      await keys.expectFocusOn(link);
    }
    await keys.tabBackTo(nav.getByRole("link", { name: "Back to app" }));
    await keys.press("Enter");
    await keys.expectOn("/my-tasks/assigned", "My tasks");
  });
});

for (const id of [
  "my-tasks-assigned",
  "inbox",
  "project-list",
  "project-board",
  "task-detail",
  "settings-security-and-access",
  "settings-api-keys",
]) {
  const screen = screenOf(id);
  test(`${screen.title}: Tab visits every control once and leaves the page, every stop shows a focus indicator, and Shift+Tab visits them in reverse`, async ({
    openByKeyboard,
  }) => {
    const keys = await openByKeyboard({ screen });
    await keys.expectTabOrder({ kind: "page" });
  });
}

function pageTrapping(key: "Tab" | "Shift+Tab" | "nothing"): string {
  return `
    <title>Three buttons</title>
    <button>One</button><button>Two</button><button>Three</button>
    <script>
      addEventListener("keydown", (event) => {
        if (event.key !== "Tab") return;
        if ((event.shiftKey ? "Shift+Tab" : "Tab") !== ${JSON.stringify(key)}) return;
        event.preventDefault();
        const buttons = [...document.querySelectorAll("button")];
        const at = buttons.indexOf(document.activeElement);
        const last = buttons.length - 1;
        const next = event.shiftKey
          ? (at <= 0 ? last : at - 1)
          : (at === last ? 0 : at + 1);
        buttons[next].focus();
      });
    </script>
  `;
}

function pageBlurringAtItsEdge(key: "Tab" | "Shift+Tab"): string {
  return `
    <title>Three buttons</title>
    <button>One</button><button>Two</button><button>Three</button>
    <script>
      addEventListener("keydown", (event) => {
        if (event.key !== "Tab") return;
        const buttons = [...document.querySelectorAll("button")];
        if (document.activeElement === document.body) {
          event.preventDefault();
          buttons.at(event.shiftKey ? -1 : 0).focus();
          return;
        }
        if ((event.shiftKey ? "Shift+Tab" : "Tab") !== ${JSON.stringify(key)}) return;
        if (document.activeElement !== buttons.at(event.shiftKey ? 0 : -1)) return;
        event.preventDefault();
        document.activeElement.blur();
      });
    </script>
  `;
}

test("the focus walk reaches the start of a long navigation and checks each indicator", async ({
  page,
}) => {
  await page.setContent(`
    <style> a:focus-visible { outline: 2px solid #184c8d; } </style>
    <nav>${Array.from({ length: 100 }, (_, index) => `<a href="#${index}">Link ${index}</a>`).join(" ")}</nav>
  `);
  await page.getByRole("link", { name: "Link 99", exact: true }).focus();
  await moveFocusTo(
    page,
    "Shift+Tab",
    page.getByRole("link", { name: "Link 0", exact: true }),
  );
});

test("the focus walk fails when Shift+Tab does not move focus", async ({
  page,
}) => {
  await page.setContent(`
    <button>First</button><button>Second</button>
    <script>
      addEventListener("keydown", (event) => {
        if (event.key === "Tab" && event.shiftKey) event.preventDefault();
      });
    </script>
  `);
  const second = page.getByRole("button", { name: "Second" });
  await second.focus();
  await expect(
    moveFocusTo(page, "Shift+Tab", page.getByRole("button", { name: "First" })),
  ).rejects.toThrow("Shift+Tab moves focus on the way to");
  await expect(second).toBeFocused();
});

test("the page Tab walk passes a page that Tab and Shift+Tab move out of, and fails a page that traps Tab or Shift+Tab, or that cancels either at its edge, leaves nothing focused and takes the next key back in, naming the key", async ({
  page,
}) => {
  const keys = new KeyboardOnly(page);
  const show = async (content: string) => {
    await page.goto("about:blank");
    await page.setContent(content);
  };
  await show(pageTrapping("nothing"));
  await keys.expectTabOrder({ kind: "page" });
  for (const content of [pageTrapping("Tab"), pageBlurringAtItsEdge("Tab")]) {
    await show(content);
    await expect(keys.expectTabOrder({ kind: "page" })).rejects.toThrow(
      "Tab moves out of the page past its last control",
    );
  }
  for (const content of [
    pageTrapping("Shift+Tab"),
    pageBlurringAtItsEdge("Shift+Tab"),
  ]) {
    await show(content);
    await expect(keys.expectTabOrder({ kind: "page" })).rejects.toThrow(
      "Shift+Tab moves out of the page past its first control",
    );
  }
});

test("the page Tab walk fails a page whose controls show focus when Tab reaches them but not when Shift+Tab does", async ({
  page,
}) => {
  const keys = new KeyboardOnly(page);
  await page.setContent(`
    <title>Three buttons</title>
    <style>
      button:focus-visible { outline: 2px solid #184c8d; }
      .back button:focus-visible { outline: none; }
    </style>
    <button>One</button><button>Two</button><button>Three</button>
    <script>
      addEventListener("keydown", (event) => {
        document.body.classList.toggle("back", event.key === "Tab" && event.shiftKey);
      });
    </script>
  `);
  await expect(keys.expectTabOrder({ kind: "page" })).rejects.toThrow(
    "focus stops that Shift+Tab reaches without a visible focus indicator",
  );
});

test("the focus check accepts a focus ring on a control or on its drawn ::after and a shadow ring that fades in, names a control whose only shadow shows without focus too, also when a :first-child or [name] selector draws it, whose focus shadow is transparent, whose focus ring is on a ::before that is not drawn, or that lies outside the viewport, and leaves focus, a checked radio and a text selection as they were", async ({
  page,
}) => {
  await page.setContent(`
    <style>
      button { position: relative; box-shadow: 0 1px 3px rgb(0 0 0 / 0.4); transition: box-shadow 1s, outline-color 1s; }
      button:focus-visible { outline: none; }
      .ring:focus-visible { outline: 2px solid #184c8d; outline-offset: 2px; }
      .drawn::after { content: ""; position: absolute; inset: 0; }
      .drawn:focus-visible::after, .undrawn:focus-visible::before { outline: 2px solid #184c8d; }
      .clear:focus-visible { box-shadow: 0 0 0 3px transparent; }
      .away { position: absolute; left: -500px; }
      .away:focus-visible { outline: 2px solid #184c8d; }
      .first:first-child, .named[name], .glow:focus-visible { box-shadow: 0 0 0 3px #184c8d; }
    </style>
    <button class="ring">Focus ring</button>
    <button class="drawn">Ring drawn after</button>
    <button class="glow">Shadow ring that fades in</button>
    <button>Permanent shadow</button>
    <button class="clear">Clear shadow</button>
    <button class="undrawn">Ring on nothing</button>
    <button class="away">Off screen</button>
    <p><button class="first">First child shadow</button> <span>beside it</span></p>
    <button class="named" name="kept">Named shadow</button>
    <form>
      <input type="radio" name="choice" aria-label="Other choice">
      <input type="radio" name="choice" aria-label="Chosen" class="ring" checked>
      <input aria-label="Draft" class="ring" value="Water the ferns">
    </form>
  `);
  const missing: (string | null)[] = [];
  const stillFocused: (string | null)[] = [];
  for (let press = 0; press < 11; press++) {
    await page.keyboard.press("Tab");
    const before = await page.evaluate(
      () => document.activeElement?.outerHTML ?? null,
    );
    missing.push((await activeFocusStop(page)).missingIndicator);
    stillFocused.push(
      await page.evaluate(
        (was) =>
          document.activeElement?.outerHTML === was &&
          document.activeElement.matches(":focus-visible")
            ? null
            : `${was} lost focus`,
        before,
      ),
    );
  }
  expect(missing).toEqual([
    null,
    null,
    null,
    expect.stringContaining('"Permanent shadow" shows no visible outline'),
    expect.stringContaining('"Clear shadow" shows no visible outline'),
    expect.stringContaining('"Ring on nothing" shows no visible outline'),
    expect.stringContaining('"Off screen" is not visible in the viewport'),
    expect.stringContaining('"First child shadow" shows no visible outline'),
    expect.stringContaining('"Named shadow" shows no visible outline'),
    null,
    null,
  ]);
  expect(stillFocused, "every checked control keeps its focus").toEqual(
    Array(11).fill(null),
  );
  const draft = page.getByRole("textbox", { name: "Draft" });
  await expect(draft).toBeFocused();
  expect(
    await draft.evaluate((field: HTMLInputElement) => [
      field.value,
      field.selectionStart,
      field.selectionEnd,
    ]),
  ).toEqual(["Water the ferns", 0, "Water the ferns".length]);
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("radio", { name: "Chosen" })).toBeFocused();
  await expect(page.getByRole("radio", { name: "Chosen" })).toBeChecked();
  await expect(
    page.getByRole("radio", { name: "Other choice" }),
  ).not.toBeChecked();
});
