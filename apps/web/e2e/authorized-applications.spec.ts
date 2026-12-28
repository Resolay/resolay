import {
  createTaskRoute,
  listOAuthGrantsRoute,
  type OAuthGrant,
  revokeOAuthGrantRoute,
  updateUserRoute,
} from "@resolay/schema";
import { expectFocusShown, moveFocusTo } from "./acceptance/keyboard.ts";
import { serverUrl } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { callMcp, refreshWith, testClient } from "./mcp-client.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, locale: "en-US", timezoneId: "UTC" });

const time = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

function revokeNameOf(grant: OAuthGrant): string {
  return `Revoke access for ${grant.client.name} on ${grant.resource}, authorized ${time.format(new Date(grant.createdAt))}`;
}

function revokeTextOf(grant: OAuthGrant): string {
  return `${grant.client.name} loses its connection to ${grant.resource} at once, and its tokens stop working. You authorized this connection on ${time.format(new Date(grant.createdAt))}.`;
}

async function signedInReader(page: Page): Promise<Reader> {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await openSignedIn(page, reader.api);
  return reader;
}

async function connect(
  page: Page,
  name: string,
  endpoints: readonly ("/mcp" | "/mcp/readonly")[] = ["/mcp"],
) {
  const client = await testClient(name);
  try {
    for (const endpoint of endpoints) await client.connect(page, endpoint);
  } finally {
    client.close();
  }
}

async function grantsOf(reader: Reader): Promise<OAuthGrant[]> {
  return (await reader.api.request(listOAuthGrantsRoute)).data;
}

function authorizedApplications(page: Page): Locator {
  return page.getByRole("region", { name: "Authorized applications" });
}

async function openGrantList(page: Page) {
  let reads = 0;
  const onMount = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === listOAuthGrantsRoute.path &&
      ++reads === 2,
  );
  await page.goto("/settings/account/security");
  await (await onMount).finished();
  return authorizedApplications(page);
}

function scrollsSideways(element: Locator): Promise<boolean> {
  return element.evaluate((box) => box.scrollWidth > box.clientWidth);
}

test("a person sees the MCP client they connected under Authorized applications at desktop width and at 390 pixels, revokes its access, and its tokens stop working", async ({
  page,
}) => {
  const reader = await signedInReader(page);
  const mcpUrl = new URL("/mcp", serverUrl).href;
  const client = await testClient("Test client");
  const tokens = await client.connect(page).finally(client.close);
  const bearer = `Bearer ${tokens.access_token}`;
  expect((await callMcp(mcpUrl, bearer)).status).toBe(200);
  const [grant] = await grantsOf(reader);
  if (grant === undefined || grant.lastUsedAt === null) {
    throw new Error("The grant is listed and its token was just used");
  }

  const section = await openGrantList(page);
  const row = section.getByRole("listitem");
  await expect(row).toHaveCount(1);
  const authorized = time.format(new Date(grant.createdAt));
  for (const shown of [
    "Test client",
    "registered",
    "/mcp",
    "Full access",
    `Authorized ${authorized}`,
    `Last used ${time.format(new Date(grant.lastUsedAt))}`,
  ]) {
    await expect(row.getByText(shown, { exact: true })).toBeVisible();
  }
  const revoke = row.getByRole("button", {
    name: `Revoke access for Test client on /mcp, authorized ${authorized}`,
    exact: true,
  });
  await expect(revoke).toHaveText("Revoke access");
  await expectNoHorizontalScroll(page);

  await resizeApp(page, { width: 390, height: 844 });
  await expect(row.getByText("Test client", { exact: true })).toBeVisible();
  await revoke.scrollIntoViewIfNeeded();
  const box = await revoke.boundingBox();
  expect(box !== null && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  await expectNoHorizontalScroll(page);

  await revoke.click();
  const dialog = page.getByRole("dialog", { name: "Revoke access" });
  await expect(dialog).toHaveAccessibleDescription(
    `Test client loses its connection to /mcp at once, and its tokens stop working. You authorized this connection on ${authorized}.`,
  );
  await dialog.getByRole("button", { name: "Revoke access" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);
  await expect(
    section.getByText("No authorized applications.", { exact: true }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);

  expect((await callMcp(mcpUrl, bearer)).status).toBe(401);
  const refreshed = await refreshWith(
    client.clientId,
    tokens.refresh_token ?? "",
  );
  expect(refreshed.status).toBe(400);
  expect(await refreshed.json()).toMatchObject({ error: "invalid_grant" });
});

test("two grants of one test client show as two rows whose Revoke access buttons, and the dialogs they open, name the client, the endpoint and the time each was authorized, so the two names differ", async ({
  page,
}) => {
  const reader = await signedInReader(page);
  await connect(page, "Test client", ["/mcp", "/mcp/readonly"]);
  const grants = await grantsOf(reader);
  expect(grants.map((grant) => grant.resource).sort()).toEqual([
    "/mcp",
    "/mcp/readonly",
  ]);
  expect(new Set(grants.map(revokeNameOf)).size).toBe(2);

  const section = await openGrantList(page);
  await expect(section.getByRole("listitem")).toHaveCount(2);
  await expect(
    section.getByRole("button", { name: "Revoke access for Test client" }),
  ).toHaveCount(2);
  const dialog = page.getByRole("dialog", { name: "Revoke access" });
  for (const grant of grants) {
    const revoke = section.getByRole("button", {
      name: revokeNameOf(grant),
      exact: true,
    });
    await expect(revoke).toHaveCount(1);
    await revoke.click();
    await expect(dialog).toHaveAccessibleDescription(revokeTextOf(grant));
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
  }
});

test("at 390 pixels wide and from the keyboard alone, Revoke access opens its dialog with focus on Cancel, Escape and Cancel close it with focus back on that button, and after a revoke focus moves to the next grant's Revoke access, to the previous one's when the last row went, and to the section heading when none is left", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const reader = await signedInReader(page);
  for (const name of [
    "First test client",
    "Second test client",
    "Third test client",
  ]) {
    await connect(page, name);
  }
  const section = await openGrantList(page);
  await expect(section.getByRole("listitem")).toHaveCount(3);
  const revokeFor = (name: string) =>
    section.getByRole("button", { name: `Revoke access for ${name} on` });
  const dialog = page.getByRole("dialog", { name: "Revoke access" });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const confirm = dialog.getByRole("button", { name: "Revoke access" });
  const revokeFromKeyboard = async () => {
    await page.keyboard.press("Enter");
    await expectFocusShown(page, cancel);
    await page.keyboard.press("Tab");
    await expectFocusShown(page, confirm);
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
  };

  await moveFocusTo(page, "Tab", revokeFor("Second test client"));
  await page.keyboard.press("Enter");
  await expectFocusShown(page, cancel);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expectFocusShown(page, revokeFor("Second test client"));
  await page.keyboard.press("Enter");
  await expectFocusShown(page, cancel);
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expectFocusShown(page, revokeFor("Second test client"));

  await revokeFromKeyboard();
  await expect(revokeFor("Second test client")).toHaveCount(0);
  await expectFocusShown(page, revokeFor("First test client"));

  await revokeFromKeyboard();
  await expect(revokeFor("First test client")).toHaveCount(0);
  await expectFocusShown(page, revokeFor("Third test client"));

  await revokeFromKeyboard();
  await expect(
    section.getByText("No authorized applications.", { exact: true }),
  ).toBeVisible();
  await expectFocusShown(
    page,
    section.getByRole("heading", { name: "Authorized applications" }),
  );
  expect(await grantsOf(reader)).toEqual([]);
});

test("Revoke access confirmed on an open page for a grant already revoked through the API removes its row with no error shown, and focus moves as after any revoke: to the next grant's Revoke access, and to the section heading when none is left", async ({
  page,
}) => {
  const reader = await signedInReader(page);
  for (const name of ["First test client", "Second test client"]) {
    await connect(page, name);
  }
  const grants = await grantsOf(reader);
  const section = await openGrantList(page);
  await expect(section.getByRole("listitem")).toHaveCount(2);
  const dialog = page.getByRole("dialog", { name: "Revoke access" });
  const revokeFor = (name: string) =>
    section.getByRole("button", { name: `Revoke access for ${name} on` });
  const revokedElsewhereThenOnThePage = async (name: string) => {
    const grant = grants.find((listed) => listed.client.name === name);
    if (grant === undefined) throw new Error(`${name} is listed`);
    await reader.api.request(revokeOAuthGrantRoute, {
      params: { id: grant.id },
    });
    await expectFocusShown(page, revokeFor(name));
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expectFocusShown(
      page,
      dialog.getByRole("button", { name: "Revoke access" }),
    );
    const reloaded = page.waitForResponse(`**${listOAuthGrantsRoute.path}`);
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await (await reloaded).finished();
    await expect(revokeFor(name)).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
  };

  await moveFocusTo(page, "Tab", revokeFor("Second test client"));
  await revokedElsewhereThenOnThePage("Second test client");
  await expectFocusShown(page, revokeFor("First test client"));

  await revokedElsewhereThenOnThePage("First test client");
  await expect(
    section.getByText("No authorized applications.", { exact: true }),
  ).toBeVisible();
  await expectFocusShown(
    page,
    section.getByRole("heading", { name: "Authorized applications" }),
  );
});

async function revokeWithNextEndedElsewhere(
  page: Page,
  names: readonly string[],
) {
  const reader = await signedInReader(page);
  for (const name of names) await connect(page, name);
  const [first, next] = await grantsOf(reader);
  if (first === undefined || next === undefined) {
    throw new Error("Two grants are listed");
  }
  const section = await openGrantList(page);
  await expect(section.getByRole("listitem")).toHaveCount(names.length);
  await reader.api.request(revokeOAuthGrantRoute, { params: { id: next.id } });
  const reload = Promise.withResolvers<void>();
  await page.route(`**${listOAuthGrantsRoute.path}`, async (route) => {
    await reload.promise;
    await route.continue();
  });
  const revokeOf = (grant: OAuthGrant) =>
    section.getByRole("button", { name: revokeNameOf(grant), exact: true });

  await moveFocusTo(page, "Tab", revokeOf(first));
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Revoke access" });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    dialog.getByRole("button", { name: "Revoke access" }),
  ).toBeFocused();
  const reloading = page.waitForRequest(`**${listOAuthGrantsRoute.path}`);
  await page.keyboard.press("Enter");
  await reloading;
  await expect(page.getByRole("dialog")).toBeHidden();
  await expectFocusShown(page, revokeOf(next));

  return {
    section,
    loadAgain: async () => {
      reload.resolve();
      await expect(revokeOf(next)).toHaveCount(0);
    },
  };
}

test("when the list loads again after Revoke access and the grant that took the focus has ended elsewhere, focus moves on to the next remaining Revoke access", async ({
  page,
}) => {
  const { section, loadAgain } = await revokeWithNextEndedElsewhere(page, [
    "First test client",
    "Second test client",
    "Third test client",
  ]);
  await loadAgain();
  await expectFocusShown(
    page,
    section.getByRole("button", {
      name: "Revoke access for First test client on",
    }),
  );
});

test("when the list loads again after Revoke access and the last remaining grant has ended elsewhere, focus moves to the section heading", async ({
  page,
}) => {
  const { section, loadAgain } = await revokeWithNextEndedElsewhere(page, [
    "First test client",
    "Second test client",
  ]);
  await loadAgain();
  await expectFocusShown(
    page,
    section.getByRole("heading", { name: "Authorized applications" }),
  );
});

test("when the person has clicked away from the button that took the focus after Revoke access, loading the list again does not move the focus", async ({
  page,
}) => {
  const { section, loadAgain } = await revokeWithNextEndedElsewhere(page, [
    "First test client",
    "Second test client",
    "Third test client",
  ]);
  await section
    .getByText("MCP clients you approved to connect to Resolay.")
    .click();
  await expect(page.locator("body")).toBeFocused();
  await loadAgain();
  await expect(page.locator("body")).toBeFocused();
});

test("after Revoke access succeeds, the row leaves the list and focus moves to the section heading even when the list fails to load again", async ({
  page,
}) => {
  await signedInReader(page);
  await connect(page, "Test client");
  const section = await openGrantList(page);
  await expect(section.getByRole("listitem")).toHaveCount(1);
  await page.route(`**${listOAuthGrantsRoute.path}`, (route) =>
    route.fulfill({ status: 500 }),
  );

  const revoke = section.getByRole("button", { name: "Revoke access for" });
  await moveFocusTo(page, "Tab", revoke);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");

  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(section.getByRole("listitem")).toHaveCount(0);
  await expectFocusShown(
    page,
    section.getByRole("heading", { name: "Authorized applications" }),
  );
});

test("a client name of 200 characters without a break wraps inside its row and inside the Revoke access dialog, and neither scrolls sideways at 390 pixels", async ({
  page,
}) => {
  const name = "Testclient".repeat(20);
  expect(name).toHaveLength(200);
  await page.setViewportSize({ width: 390, height: 844 });
  await signedInReader(page);
  await connect(page, name);

  await page.goto("/settings/account/security");
  const list = authorizedApplications(page).getByRole("list", {
    name: "Authorized applications",
  });
  const shown = list.getByText(name, { exact: true });
  await expect(shown).toBeVisible();
  expect(await scrollsSideways(list)).toBe(false);
  const [listBox, nameBox] = await boxesOf(list, shown);
  expect(
    listBox !== null &&
      nameBox !== null &&
      nameBox.x >= listBox.x &&
      nameBox.x + nameBox.width <= listBox.x + listBox.width,
  ).toBe(true);
  await expectNoHorizontalScroll(page);

  await list.getByRole("button", { name: "Revoke access" }).click();
  const dialog = page.getByRole("dialog", { name: "Revoke access" });
  await expect(dialog).toContainText(name);
  expect(await scrollsSideways(dialog)).toBe(false);
  const dialogBox = await dialog.boundingBox();
  expect(
    dialogBox !== null &&
      dialogBox.x >= 0 &&
      dialogBox.x + dialogBox.width <= 390,
  ).toBe(true);
});

test("a client name that looks like markup shows as its literal text in the row, in the Revoke access name and in the dialog", async ({
  page,
}) => {
  const name = '<b>Test client</b> & "quotes"';
  const reader = await signedInReader(page);
  await connect(page, name);
  const [grant] = await grantsOf(reader);
  if (grant === undefined) throw new Error("The grant is listed");
  expect(grant.client.name).toBe(name);

  await page.goto("/settings/account/security");
  const row = authorizedApplications(page).getByRole("listitem");
  const shown = row.getByText(name, { exact: true });
  await expect(shown).toBeVisible();
  expect(await shown.textContent()).toBe(name);
  await expect(row.locator("b")).toHaveCount(0);
  const revoke = row.getByRole("button", { name: "Revoke access" });
  await expect(revoke).toHaveAccessibleName(revokeNameOf(grant));

  await revoke.click();
  const dialog = page.getByRole("dialog", { name: "Revoke access" });
  await expect(dialog).toHaveAccessibleDescription(revokeTextOf(grant));
  expect(
    await dialog.getByText(revokeTextOf(grant), { exact: true }).textContent(),
  ).toBe(revokeTextOf(grant));
  await expect(dialog.locator("b")).toHaveCount(0);
});

test("a workspace admin opens App connections on a task to see the app, its client ID and who approved it, also after deactivating that person ended the connection, a failed refresh shows its error and no entries, and a member does not see the list", async ({
  browser,
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await signedInReader(page);
  const client = await testClient("Test client");
  const tokens = await client.connect(page).finally(client.close);
  const { task } = await reader.api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Parse the fixtures" },
  });
  const saved = await callMcp(
    new URL("/mcp", serverUrl).href,
    `Bearer ${tokens.access_token}`,
    {
      name: "save_comment",
      arguments: { taskId: task.id, body: "Written by the app" },
    },
  );
  expect(saved.status).toBe(200);
  const [grant] = await grantsOf(reader);
  if (grant === undefined) throw new Error("The grant is listed");
  const appConnections = (on: Page) =>
    on.getByRole("group").filter({ hasText: "App connections" });
  const openTask = async (on: Page) => {
    await on.goto(`/tasks/${task.identifier}`);
    await expect(on.getByText("Written by the app")).toBeVisible();
  };
  await openTask(page);
  await expect(appConnections(page)).toHaveCount(0);
  await api.request(updateUserRoute, {
    params: { id: reader.user.id },
    body: { deactivated: true },
  });

  const asAdmin = await (await browser.newContext()).newPage();
  await openSignedIn(asAdmin, api);
  let loads = 0;
  asAdmin.on("request", (request) => {
    if (request.url().includes("/connection-events")) loads += 1;
  });
  await openTask(asAdmin);
  const list = appConnections(asAdmin);
  await expect(list).toBeVisible();
  const path = "**/api/v1/connection-events*";
  let answer: "page" | "error" | "server" = "page";
  await asAdmin.route(path, async (route) => {
    if (answer === "server") return route.fallback();
    if (answer === "error") return route.fulfill({ status: 500 });
    const response = await route.fetch();
    const json = { ...(await response.json()), nextCursor: "more" };
    await route.fulfill({ response, json });
  });
  expect(loads).toBe(0);
  await list.getByText("App connections").click();
  const entry = list.getByRole("listitem");
  await expect(entry).toHaveCount(1);
  const name = `${reader.user.displayName} (suspended)`;
  await expect(entry).toContainText(`${name} comment.created`);
  await expect(entry).toContainText(`Test client, approved by ${name} (ended)`);
  await expect(entry).toContainText(client.clientId);
  await expect(entry).toContainText(grant.id);

  const loadMore = list.getByRole("button", { name: "Load more" });
  await expect(loadMore).toBeVisible();

  answer = "error";
  await asAdmin
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Refresh the list");
  await asAdmin.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(list.getByRole("alert")).toBeVisible();
  await expect(list.getByRole("list")).toHaveCount(0);
  await expect(loadMore).toHaveCount(0);

  answer = "server";
  const usersList = /\/api\/v1\/users\?/;
  const held = Promise.withResolvers<void>();
  await asAdmin.route(usersList, async (route) => {
    await held.promise;
    await route.fulfill({ status: 500 });
  });
  await openTask(asAdmin);
  await list.getByText("App connections").click();
  const approved = `Test client, approved by ${name} (ended)`;
  await expect(entry.filter({ hasText: approved })).toHaveCount(1);
  held.resolve();
  await expect(list.getByRole("alert")).toBeVisible();
  await expect(entry.filter({ hasText: approved })).toHaveCount(1);
});
