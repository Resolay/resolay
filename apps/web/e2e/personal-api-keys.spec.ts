import { createTokenRoute, listTokensRoute, meRoute } from "@resolay/schema";
import { createClient, isProblem } from "@resolay/sdk";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import { signedInApi } from "./api.ts";
import { admin, forwardedFor, ownAddress, serverUrl } from "./instance.ts";
import {
  cellsOf,
  expectExplicitRoles,
  onThePage,
  stacked,
} from "./key-tables.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { openSettings } from "./workspace-menu.ts";

test.use({
  ...unrecorded,
  locale: "en-US",
  timezoneId: "UTC",
  permissions: ["clipboard-read", "clipboard-write"],
});

async function copied(page: Page, shown: Locator, label: string) {
  const button = shown.getByRole("button", { name: label });
  await button.click();
  await expect(button).toHaveText("Copied");
  return page.evaluate<string>("navigator.clipboard.readText()");
}

async function openApiKeys(page: Page) {
  const settings = await openSettings(page);
  await settings.getByRole("link", { name: "API keys" }).click();
  await expect(page).toHaveURL("/settings/account/api-keys");
  await expect(
    page.getByRole("heading", { name: "API keys", exact: true, level: 1 }),
  ).toBeVisible();
  return page.getByRole("region", { name: "API keys" });
}

function keyClient(secret: string) {
  return createClient({
    baseUrl: serverUrl.origin,
    token: secret,
    headers: { [forwardedFor]: ownAddress() },
  });
}

function storedByTheBrowser(page: Page): Promise<string[]> {
  return page.evaluate<string[]>(`(async () => {
    const stored = [];
    for (const storage of [localStorage, sessionStorage]) {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        stored.push(key, storage.getItem(key));
      }
    }
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        const response = await cache.match(request);
        stored.push(request.url, response === undefined ? "" : await response.text());
      }
    }
    return stored;
  })()`);
}

const time = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

test("a personal API key shows its secret once, works with the API, is stored nowhere in the browser, and stops working once revoked", async ({
  page,
}) => {
  await page.goto("/sign-in");
  await expect
    .poll(() => page.evaluate("navigator.serviceWorker.controller !== null"))
    .toBe(true);
  await signIn(page, admin);
  const keys = await openApiKeys(page);
  await expect(keys.getByText("No API keys.")).toBeVisible();

  const permissions = keys.getByRole("group", { name: "Permissions" });
  await expect(
    permissions.getByRole("checkbox", { name: "Manage webhooks" }),
  ).toBeDisabled();
  await expect(
    permissions.getByRole("checkbox", { name: "Admin", exact: true }),
  ).toBeDisabled();
  await keys.getByLabel("Name").fill("Deploy script");
  await permissions
    .getByRole("radio", { name: "Only selected permissions" })
    .check();
  await permissions
    .getByRole("checkbox", { name: "Read", exact: true })
    .check();
  await keys.getByLabel("Expiration").selectOption({ label: "30 days" });
  await keys.getByRole("button", { name: "Create API key" }).click();

  const shown = keys.getByRole("status");
  await expect(shown).toContainText(
    "Copy your API key now. You will not see it again.",
  );
  const secret = await copied(page, shown, "Copy API key");
  expect(
    /^rsp_\w+$/.test(secret),
    "the copied text is a personal API key",
  ).toBe(true);
  await expect
    .poll(
      async () =>
        (await shown.locator("code").textContent())?.trim() === secret,
      { message: "the shown key is the copied one" },
    )
    .toBe(true);
  const asKey = keyClient(secret);
  expect((await asKey.request(meRoute)).scopes).toEqual(["read"]);

  await shown.getByRole("button", { name: "Done" }).click();
  await expect(shown).toHaveCount(0);
  await expect
    .poll(() => onThePage(page, secret), {
      message: "the key is gone from the page",
    })
    .toBe(false);

  await page.reload();
  const row = keys.getByRole("row").filter({ hasText: "Deploy script" });
  await expect(row).toBeVisible();
  expect(await onThePage(page, secret), "the reloaded page shows no key").toBe(
    false,
  );
  expect(
    (await page.content()).includes(secret),
    "the page source holds no key",
  ).toBe(false);
  const stored = await storedByTheBrowser(page);
  expect(stored).toContain(new URL("/api/v1/me", serverUrl).href);
  expect(
    stored.some((value) => value.includes(secret)),
    "the browser stores no key",
  ).toBe(false);

  const [listed] = await (await signedInApi(admin)).requestAll(
    listTokensRoute,
    { query: { limit: 200 } },
  );
  if (listed === undefined) throw new Error("The created key is listed");
  expect(secret.startsWith(listed.prefix)).toBe(true);
  if (listed.expiresAt === null || listed.lastUsedAt === null) {
    throw new Error("The key expires in 30 days and was just used");
  }
  await expect(keys.getByRole("columnheader")).toHaveText([
    "Name",
    "Prefix",
    "Permissions",
    "Created",
    "Expires",
    "Last used",
    "Actions",
  ]);
  const shownAt = (at: string) => time.format(new Date(at));
  await expect
    .poll(() => cellsOf(row, listed.prefix))
    .toEqual([
      "Deploy script",
      "its prefix",
      "Read",
      shownAt(listed.createdAt),
      shownAt(listed.expiresAt),
      shownAt(listed.lastUsedAt),
      "Revoke",
    ]);

  await row.getByRole("button", { name: "Revoke Deploy script" }).click();
  const dialog = page.getByRole("dialog", { name: "Revoke API key" });
  await expect(dialog).toContainText("Deploy script stops working at once.");
  await dialog.getByRole("button", { name: "Revoke" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);
  await expect(keys.getByText("No API keys.")).toBeVisible();
  const afterRevoke = await asKey.request(meRoute).then(
    () => null,
    (error: unknown) => error,
  );
  expect(isProblem(afterRevoke, "unauthenticated")).toBe(true);
});

test("Security & access keeps the account security sections and has no API keys section", async ({
  page,
}) => {
  await signIn(page, admin);
  await page.goto("/settings/account/security");
  await expect(
    page.getByRole("heading", { name: "Security & access", level: 1 }),
  ).toBeVisible();
  for (const name of [
    "Sign-in methods",
    "Two-factor authentication",
    "Authorized applications",
  ]) {
    await expect(page.getByRole("region", { name })).toBeVisible();
  }
  await expect(page.getByRole("region", { name: /API keys/ })).toHaveCount(0);
});

const hundredCharacterName = `Nightly${"Backup".repeat(15)}Key`;

for (const width of [390, 800, 1280]) {
  test(`at ${width} pixels wide the API keys table exposes its rows and cells, a 100-character name wraps inside it, and each key's Revoke shows whole, enabled and named for its key, and revokes it from the keyboard`, async ({
    page,
  }) => {
    expect(hundredCharacterName).toHaveLength(100);
    const { api, project } = await workspace();
    const reader = await newReader(api, project);
    const names = [hundredCharacterName, "Deploy script"];
    for (const name of names) {
      await reader.api.request(createTokenRoute, {
        body: { name, scopes: ["read"], expiresInDays: 30 },
      });
    }
    await page.setViewportSize({ width, height: 844 });
    await signIn(page, reader.credentials);
    await page.goto("/settings/account/api-keys");
    const table = page
      .getByRole("region", { name: "API keys" })
      .getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveText([
      "Name",
      "Prefix",
      "Permissions",
      "Created",
      "Expires",
      "Last used",
      "Actions",
    ]);
    await expect(table.getByRole("row")).toHaveCount(names.length + 1);
    if (width < 768) {
      expect(await stacked(table), "the table stacks below 768 pixels").toBe(
        true,
      );
    }
    await expectExplicitRoles(table, { rows: names.length, columns: 7 });
    expect(
      await table.evaluate((element) => {
        const box = element.parentElement;
        return box !== null && box.scrollWidth <= box.clientWidth;
      }),
      "the table fits without scrolling sideways",
    ).toBe(true);

    for (const name of names) {
      const row = table.getByRole("row").filter({ hasText: name });
      await expect(row.getByRole("cell")).toHaveCount(7);
      await expect(row.getByRole("cell").first()).toHaveText(name);
      await expect(
        row.getByRole("cell", { name, exact: true }),
        "the cell's accessible name leaves out its visual column label",
      ).toHaveCount(1);
      const revoke = row.getByRole("button", {
        name: `Revoke ${name}`,
        exact: true,
      });
      await expect(revoke).toBeEnabled();
      await revoke.evaluate((button) =>
        button.scrollIntoView({ block: "center" }),
      );
      await expect(revoke).toBeInViewport({ ratio: 1 });
    }

    const longRow = table
      .getByRole("row")
      .filter({ hasText: hundredCharacterName });
    await page.evaluate("window.scrollTo(0, 0)");
    await moveFocusTo(
      page,
      "Tab",
      longRow.getByRole("button", { name: `Revoke ${hundredCharacterName}` }),
    );
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Revoke API key" });
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Revoke" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(longRow).toHaveCount(0);
    await expect(table.getByRole("row")).toHaveCount(names.length);
  });
}

test("a member is offered only the permissions a member holds, and a full access key gets exactly those", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);
  const keys = await openApiKeys(page);

  const permissions = keys.getByRole("group", { name: "Permissions" });
  await expect(permissions.getByRole("checkbox")).toHaveCount(3);
  for (const name of ["Read", "Create and update tasks", "Create comments"]) {
    await expect(
      permissions.getByRole("checkbox", { name, exact: true }),
    ).toBeVisible();
  }
  await expect(
    permissions.getByRole("checkbox", { name: "Manage webhooks" }),
  ).toHaveCount(0);
  await expect(
    permissions.getByRole("checkbox", { name: "Admin", exact: true }),
  ).toHaveCount(0);

  await keys.getByLabel("Name").fill("Reader script");
  await expect(
    permissions.getByRole("radio", { name: "Full access" }),
  ).toBeChecked();
  await keys.getByRole("button", { name: "Create API key" }).click();
  const secret = await copied(page, keys.getByRole("status"), "Copy API key");
  const { scopes } = await keyClient(secret).request(meRoute);
  expect(new Set(scopes)).toEqual(
    new Set(["read", "tasks:write", "comments:write"]),
  );
});
