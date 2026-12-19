import { expect, type Page, test } from "@playwright/test";
import { turnOnTwoFactor } from "./authenticator.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const wrongCredentials = "Invalid email or password";

async function newPerson(): Promise<Reader> {
  const { api, project } = await workspace();
  return newReader(api, project);
}

async function enterPassword(
  page: Page,
  credentials: { email: string; password: string },
) {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(credentials.email);
  await page.getByLabel("Password").fill(credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function signInWithCode(
  page: Page,
  credentials: { email: string; password: string },
  code: string,
) {
  await enterPassword(page, credentials);
  await page.getByLabel("Authentication code").fill(code);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
}

async function signOut(page: Page) {
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");
}

test("after the password, the code field has focus; a wrong code is refused with the same error as a wrong password, Back keeps the email, and Enter with the right code signs in", async ({
  page,
}) => {
  const reader = await newPerson();
  const { authenticator } = await turnOnTwoFactor(reader);

  await enterPassword(page, { ...reader.credentials, password: "not it" });
  await expect(page.getByRole("alert")).toHaveText(wrongCredentials);

  await page.getByLabel("Password").fill(reader.credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  const code = page.getByLabel("Authentication code");
  await expect(code).toBeFocused();
  await expect(code).toHaveAccessibleDescription(
    "The 6-digit code from your authenticator app, or a recovery code.",
  );
  await expect(page.getByLabel("Email")).toHaveCount(0);
  await expect(page.getByLabel("Password")).toHaveCount(0);

  await code.fill(authenticator.wrongCode());
  await code.press("Enter");
  await expect(page.getByRole("alert")).toHaveText(wrongCredentials);
  await expect(page).toHaveURL(/\/sign-in/);

  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByLabel("Email")).toHaveValue(reader.credentials.email);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByLabel("Password").fill(reader.credentials.password);
  await page.getByLabel("Password").press("Enter");
  await expect(code).toBeFocused();
  await code.fill(await authenticator.nextCode());
  await code.press("Enter");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
});

test("a recovery code typed in upper case with spaces signs in once, and the same code is refused the second time", async ({
  page,
}) => {
  const reader = await newPerson();
  const { recoveryCodes } = await turnOnTwoFactor(reader);
  const [recoveryCode] = recoveryCodes;
  if (recoveryCode === undefined) throw new Error("Ten recovery codes");
  const typed =
    ` ${recoveryCode.slice(0, 5)} ${recoveryCode.slice(5)} `.toUpperCase();

  await signInWithCode(page, reader.credentials, typed);
  await signOut(page);

  await enterPassword(page, reader.credentials);
  await page.getByLabel("Authentication code").fill(typed);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText(wrongCredentials);
  await expect(page).toHaveURL(/\/sign-in/);
});
