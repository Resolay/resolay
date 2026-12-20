import { createTaskRoute, listProjectsRoute, meRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { authMarkThemes, expectAuthMark, lookOf } from "./auth-mark.ts";
import { authenticatorFor } from "./authenticator.ts";
import { resetTwoFactorFromTheShell } from "./break-glass.ts";
import {
  admin,
  setupToken,
  workspaceName,
  workspaceSetupLock,
} from "./instance.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

test.use(unrecorded);
test.describe.configure({ lock: workspaceSetupLock });

for (const theme of authMarkThemes) {
  test(`the first-run setup page shows the favicon's Keystone mark ${lookOf(theme)} in the ${theme.colorScheme} theme, named Resolay for assistive technology`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme.colorScheme });
    await page.goto(`/setup#token=${setupToken}`);
    await expect(
      page.getByRole("heading", { name: "Set up Resolay" }),
    ).toBeVisible();
    await expectAuthMark(page, theme);
  });
}

const banner = "Turn on two-factor authentication for this account.";

async function turnOnWithTheShownSetupKey(page: Page, within: Page | Locator) {
  await expect(
    within.getByRole("img", { name: "QR code for your authenticator app" }),
  ).toBeVisible();
  const setupKey = within
    .getByRole("figure", { name: "Setup key" })
    .locator("code");
  const authenticator = authenticatorFor((await setupKey.textContent()) ?? "");
  const code = within.getByLabel("6-digit code");
  await expect(code).toBeFocused();
  await code.fill(await authenticator.nextCode());
  await within.getByRole("button", { name: "Turn on" }).click();
  await expect(
    page.getByRole("list", { name: "Recovery codes" }).getByRole("listitem"),
  ).toHaveCount(10);
  return authenticator;
}

test("set up the workspace and turn on two-factor authentication for its first admin, sign back in with a code, and after the server resets it see the banner and a task handed to you in My tasks", async ({
  page,
}) => {
  await page.goto(`/setup#token=${setupToken}`);
  await page.getByLabel("Workspace name").fill(workspaceName);
  await page.getByLabel("Your name").fill(admin.displayName);
  await page.getByLabel("Handle").fill(admin.handle);
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Create workspace" }).click();

  await expect(
    page.getByRole("heading", { name: "Set up two-factor authentication" }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "The first admin signs in with a password and a code from an authenticator app.",
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/setup/);
  await expect(page.getByText(/skip/i)).toHaveCount(0);
  const authenticator = await turnOnWithTheShownSetupKey(page, page);
  await expect(
    page.getByRole("heading", { name: "Save your recovery codes" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "I saved my recovery codes" }).click();

  await expect(page).toHaveURL("/my-tasks/assigned");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expect(page.getByText("No open tasks you hold")).toBeVisible();
  await expect(page.getByText(banner)).toHaveCount(0);

  await page.goto("/settings/account/security");
  const twoFactor = page.getByRole("region", {
    name: "Two-factor authentication",
  });
  await expect(twoFactor).toContainText("Turned on");
  await expect(twoFactor).toContainText("10 recovery codes left");
  await expect(twoFactor).toContainText(
    "The break-glass admin keeps two-factor authentication on. Only resolay-server admin reset-totp resets it.",
  );
  await expect(twoFactor.locator("code")).toHaveText(
    "resolay-server admin reset-totp",
  );
  await expect(
    twoFactor.getByRole("button", { name: "Regenerate recovery codes" }),
  ).toBeVisible();
  await expect(
    twoFactor.getByRole("button", { name: "Turn off", exact: true }),
  ).toHaveCount(0);

  await page.goto("/");
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  const code = page.getByLabel("Authentication code");
  await expect(code).toBeFocused();
  await code.fill(await authenticator.nextCode());
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL("/my-tasks/assigned");

  await resetTwoFactorFromTheShell(admin.email);
  const api = await signedInApi(admin);
  const me = await api.request(meRoute);
  const [project] = await api.requestAll(listProjectsRoute);
  if (!project) throw new Error("Setup creates a first project");
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Review the relay handbook",
      priority: 2,
      delegateId: me.id,
    },
  });

  await page.reload();
  await expect(page.getByText(banner)).toBeVisible();
  const link = page.getByRole("link", { name: task.identifier });
  const row = page.getByRole("listitem").filter({ has: link });
  await expect(link).toContainText("Review the relay handbook");
  await expect(row).toContainText("Delegate");
  await expect(
    row.getByRole("button", { name: "Priority: High" }),
  ).toBeVisible();

  await link.click();
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
  await expect(
    page.getByRole("heading", { name: "Review the relay handbook" }),
  ).toBeVisible();
});

test("the break-glass banner disappears when two-factor authentication is enabled and returns on focus after a shell reset", async ({
  page,
}) => {
  await signIn(page, admin);
  const shown = page.getByText(banner);
  await shown.getByRole("link", { name: "Go to Security & access" }).click();
  const twoFactor = page.getByRole("region", {
    name: "Two-factor authentication",
  });
  await twoFactor.getByRole("button", { name: "Turn on", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Turn on two-factor authentication",
  });
  await dialog.getByLabel("Password").fill(admin.password);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await turnOnWithTheShownSetupKey(page, dialog);
  await expect(shown).toHaveCount(0);
  await page
    .getByRole("dialog", { name: "Save your recovery codes" })
    .getByRole("button", { name: "I saved my recovery codes" })
    .click();
  await expect(twoFactor).toContainText("10 recovery codes left");
  const status = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/me/totp" &&
      response.request().method() === "GET" &&
      response.ok(),
  );
  await page.goto("/inbox");
  expect(await (await status).json()).toMatchObject({ enabled: true });
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(shown).toHaveCount(0);
  await resetTwoFactorFromTheShell(admin.email);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await expect(shown).toBeVisible();
  await expect(page).toHaveURL("/inbox");
});

test("a visible break-glass banner refreshes two-factor status after a minute and stops polling when it disappears", async ({
  page,
}) => {
  await page.clock.install();
  let checks = 0;
  await page.route("**/api/v1/me/totp", (route) => {
    checks++;
    return route.fulfill({
      json:
        checks === 1
          ? { enabled: false, createdAt: null, recoveryCodesRemaining: 0 }
          : {
              enabled: true,
              createdAt: "2026-12-20T12:00:00.000Z",
              recoveryCodesRemaining: 10,
            },
    });
  });
  await signIn(page, admin);
  const shown = page.getByText(banner);
  await expect(shown).toBeVisible();
  expect(checks).toBe(1);
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1000);
  await page.clock.runFor(60_000);
  await expect.poll(() => checks, { timeout: 5000 }).toBe(2);
  await expect
    .poll(async () => {
      await page.clock.runFor(1);
      return shown.count();
    })
    .toBe(0);
  await page.clock.runFor(120_000);
  expect(checks).toBe(2);
});
