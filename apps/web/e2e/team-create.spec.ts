import {
  createProjectRoute,
  listProjectsRoute,
  updateProjectRoute,
} from "@resolay/schema";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import { signedInApi } from "./api.ts";
import { test } from "./empty-workspace.ts";
import { admin, uniqueSuffix } from "./instance.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress } from "./test.ts";

const key = () => `T${uniqueSuffix(8).toUpperCase()}`;
const rule = "Use 2 to 10 uppercase letters or digits, starting with a letter.";
const taken = "Another team uses this key or used it before.";

test.use({ serviceWorkers: "block" });

test("suggests and validates a key, retains input on reserved keys, and opens the new team's settings", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const existing = key();
  const former = key();
  const current = key();
  const fresh = key();
  const existingTeam = await api.request(createProjectRoute, {
    body: { name: "Existing team", key: existing },
  });
  await api.request(createProjectRoute, {
    body: { name: "Renamed team", key: former },
  });
  await api.request(updateProjectRoute, {
    params: { key: former },
    body: { key: current },
  });
  const reader = await newReader(api, existingTeam);
  await openSignedIn(page, reader.api);
  const submittedKeys: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/v1/projects"
    )
      submittedKeys.push(request.postDataJSON().key);
  });
  await page.getByRole("button", { name: "Create team" }).click();
  const dialog = page.getByRole("dialog", { name: "Create team" });
  const name = dialog.getByLabel("Name");
  const keyInput = dialog.getByLabel("Key");
  await name.fill("Garden team");
  await expect(keyInput).toHaveValue("GAR");
  await expect(dialog.getByText(rule)).toBeVisible();
  await keyInput.fill("1BAD");
  await expect(keyInput).toHaveAttribute("aria-invalid", "true");
  await dialog.getByRole("button", { name: "Create team" }).click();
  await expect(keyInput).toBeFocused();
  for (const reserved of [existing, former]) {
    await keyInput.fill(reserved);
    const response = page.waitForResponse(
      (result) =>
        result.request().method() === "POST" &&
        new URL(result.url()).pathname === "/api/v1/projects",
    );
    await dialog.getByRole("button", { name: "Create team" }).click();
    expect((await response).status()).toBe(409);
    await expect(dialog.getByText(taken)).toBeVisible();
    await expect(name).toHaveValue("Garden team");
    await expect(keyInput).toHaveValue(reserved);
    await expect(keyInput).toBeFocused();
  }
  await keyInput.fill(fresh);
  await name.fill(`Garden ${fresh}`);
  await dialog.getByRole("radio", { name: "Private" }).check();
  await expect(keyInput).toHaveValue(fresh);
  const response = page.waitForResponse(
    (result) =>
      result.request().method() === "POST" &&
      new URL(result.url()).pathname === "/api/v1/projects",
  );
  await dialog.getByRole("button", { name: "Create team" }).click();
  expect((await response).status()).toBe(201);
  await expect(page).toHaveURL(`/teams/${fresh}`);
  await expect(
    page.getByRole("link", { name: `Garden ${fresh}`, exact: true }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Team settings", exact: true }).click();
  await expect(page).toHaveURL(`/teams/${fresh}/settings/general`);
  await expect(page.getByRole("region", { name: "General" })).toBeVisible();
  expect(submittedKeys).toEqual([existing, former, fresh]);
});

test("keeps the dialog locked until creation settles and creates one team", async ({
  page,
}) => {
  await signIn(page, admin);
  const fresh = key();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let received!: () => void;
  const requestReceived = new Promise<void>((resolve) => {
    received = resolve;
  });
  const submittedKeys: string[] = [];
  await page.route(
    (url) => url.pathname === "/api/v1/projects",
    async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      submittedKeys.push(route.request().postDataJSON().key);
      const response = await fetchFromItsOwnAddress(route, page.context());
      received();
      await held;
      await route.fulfill({ response });
    },
  );
  await page.getByRole("button", { name: "Create team" }).click();
  const dialog = page.getByRole("dialog", { name: "Create team" });
  const name = dialog.getByLabel("Name");
  const keyInput = dialog.getByLabel("Key");
  await name.fill("Held team");
  await keyInput.fill(fresh);
  await dialog.getByRole("radio", { name: "Private" }).check();
  await dialog.getByRole("button", { name: "Create team" }).click();
  await requestReceived;
  await expect(name).toHaveJSProperty("readOnly", true);
  await expect(keyInput).toHaveJSProperty("readOnly", true);
  await name.focus();
  await page.keyboard.type("changed");
  await keyInput.focus();
  await page.keyboard.type("changed");
  await page.keyboard.press("Enter");
  await expect(
    dialog.getByRole("button", { name: "Create team" }),
  ).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click({ force: true });
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  await expect(dialog).toBeVisible();
  await expect(name).toHaveValue("Held team");
  await expect(keyInput).toHaveValue(fresh);
  const response = page.waitForResponse(
    (result) =>
      result.request().method() === "POST" &&
      new URL(result.url()).pathname === "/api/v1/projects",
  );
  release();
  expect((await response).status()).toBe(201);
  await expect(page).toHaveURL(`/teams/${fresh}`);
  expect(submittedKeys).toEqual([fresh]);
  const api = await signedInApi(admin);
  const teams = await api.requestAll(listProjectsRoute);
  expect(teams.filter((team) => team.key === fresh)).toHaveLength(1);
});

test("opens the created team when its list refresh fails", async ({ page }) => {
  await signIn(page, admin);
  const fresh = key();
  let created = false;
  await page.route(
    (url) => url.pathname === "/api/v1/projects",
    async (route) => {
      if (route.request().method() === "POST") {
        const response = await fetchFromItsOwnAddress(route, page.context());
        created = true;
        return route.fulfill({ response });
      }
      if (created && route.request().method() === "GET")
        return route.fulfill({ status: 503, body: "Unavailable" });
      return route.continue();
    },
  );
  await page.getByRole("button", { name: "Create team" }).click();
  const dialog = page.getByRole("dialog", { name: "Create team" });
  await dialog.getByLabel("Name").fill("Refresh team");
  await dialog.getByLabel("Key").fill(fresh);
  await dialog.getByRole("radio", { name: "Private" }).check();
  const response = page.waitForResponse(
    (result) =>
      result.request().method() === "POST" &&
      new URL(result.url()).pathname === "/api/v1/projects",
  );
  const refresh = page.waitForResponse(
    (result) =>
      result.request().method() === "GET" &&
      new URL(result.url()).pathname === "/api/v1/projects" &&
      result.status() === 503,
  );
  await dialog.getByRole("button", { name: "Create team" }).click();
  expect((await response).status()).toBe(201);
  expect((await refresh).status()).toBe(503);
  await expect(page).toHaveURL(`/teams/${fresh}`);
  await expect(
    page.getByRole("heading", { name: "Refresh team" }),
  ).toBeVisible();
});

test("a member without teams can create the first team and then create tasks", async ({
  emptyWorkspace: { page, url },
}) => {
  const api = await signedInApi(admin, undefined, url);
  const suffix = uniqueSuffix(8);
  const credentials = {
    email: `first-${suffix}@example.test`,
    password: passphrases.member,
  };
  await joinByInvite(api, {
    ...credentials,
    handle: `first-${suffix}`,
    displayName: `First ${suffix}`,
    role: "member",
  });
  await signIn(page, credentials);
  await expect(
    page.getByRole("button", { name: "Create new task" }),
  ).toBeDisabled();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("button", { name: "Create team" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Create team" });
  const fresh = key();
  await dialog.getByLabel("Name").fill("First team");
  await dialog.getByLabel("Key").fill(fresh);
  await dialog.getByRole("radio", { name: "Private" }).check();
  const response = page.waitForResponse(
    (result) =>
      result.request().method() === "POST" &&
      new URL(result.url()).pathname === "/api/v1/projects",
  );
  await dialog.getByRole("button", { name: "Create team" }).click();
  expect((await response).status()).toBe(201);
  await expect(page).toHaveURL(`/teams/${fresh}`);
  await expect(
    page.getByRole("button", { name: "Create new task" }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Create new task" }).click();
  const task = page.getByRole("dialog", { name: "New task" });
  await expect(task).toBeVisible();
  await task
    .getByRole("combobox", { name: "Team" })
    .selectOption({ label: "First team" });
  await expect(task.getByRole("combobox", { name: "Team" })).not.toHaveValue(
    "",
  );
  await task.getByRole("textbox", { name: "Title" }).fill("First task");
  await expect(task.getByRole("button", { name: "Create task" })).toBeEnabled();
  const taskResponse = page.waitForResponse(
    (result) =>
      result.request().method() === "POST" &&
      new URL(result.url()).pathname === "/api/v1/tasks",
  );
  await task.getByRole("button", { name: "Create task" }).click();
  const createdTask = await taskResponse;
  expect(createdTask.status()).toBe(201);
  expect((await createdTask.json()).task.identifier).toMatch(
    new RegExp(`^${fresh}-[0-9]+$`),
  );
});

test("creates a team with a description and edits it using the keyboard", async ({
  page,
}) => {
  await signIn(page, admin);
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("Create team");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Create team" });
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.type("Keyboard team");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Control+a");
  const fresh = key();
  await page.keyboard.type(fresh);
  await page.keyboard.press("Tab");
  await expect(dialog.getByLabel("Description (optional)")).toBeFocused();
  const firstDescription = "Care for community gardens";
  await page.keyboard.type(firstDescription);
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("radio", { name: "Private" })).toBeChecked();
  const response = page.waitForResponse(
    (result) =>
      result.request().method() === "POST" &&
      new URL(result.url()).pathname === "/api/v1/projects",
  );
  await page.keyboard.press("Enter");
  expect((await response).status()).toBe(201);
  await expect(page).toHaveURL(`/teams/${fresh}`);
  await expect(page.getByText(firstDescription)).toBeVisible();

  await page
    .getByRole("main")
    .getByRole("link", { name: "Team settings", exact: true })
    .press("Enter");
  const section = page.getByRole("region", { name: "General" });
  await expect(section.getByRole("heading", { name: "General" })).toBeVisible();
  const breadcrumb = section.getByRole("link", { name: new RegExp(fresh) });
  await moveFocusTo(page, "Tab", breadcrumb);
  await page.keyboard.press("Tab");
  await expect(section.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(section.getByLabel("Key")).toBeFocused();
  await page.keyboard.press("Tab");
  const description = section.getByLabel("Description (optional)");
  await expect(description).toBeFocused();
  await expect(description).toHaveValue(firstDescription);
  await page.keyboard.press("Control+a");
  const updated = "Plant and maintain community gardens";
  await page.keyboard.type(updated);
  const saved = page.waitForResponse(
    (result) =>
      result.request().method() === "PATCH" &&
      new URL(result.url()).pathname === `/api/v1/projects/${fresh}`,
  );
  await page.keyboard.press("Enter");
  expect((await saved).status()).toBe(200);
  await page.goto(`/teams/${fresh}`);
  await expect(page.getByText(updated)).toBeVisible();
  await expect(page.getByText(firstDescription)).toHaveCount(0);
});

test("opens team creation from the narrow navigation drawer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, admin);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("button", { name: "Create team" }).click();
  const dialog = page.getByRole("dialog", { name: "Create team" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Name").fill("Narrow team");
  await dialog.getByLabel("Key").fill(key());
  await dialog.getByRole("radio", { name: "Private" }).check();
  const response = page.waitForResponse(
    (result) =>
      result.request().method() === "POST" &&
      new URL(result.url()).pathname === "/api/v1/projects",
  );
  await dialog.getByRole("button", { name: "Create team" }).click();
  expect((await response).status()).toBe(201);
  await expect(
    page.getByRole("heading", { name: "Narrow team" }),
  ).toBeVisible();
});
