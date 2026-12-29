import { readFile } from "node:fs/promises";
import { disableTotpRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { authenticatorFor, turnOnTwoFactor } from "./authenticator.ts";
import { admin, serverUrl } from "./instance.ts";
import { expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { installApiSession, signIn } from "./sign-in.ts";
import {
  expect,
  fetchFromItsOwnAddress,
  type Locator,
  type Page,
  test,
} from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

test.use({
  ...unrecorded,
  permissions: ["clipboard-read", "clipboard-write"],
});

const wrongCredentials = "Invalid email or password";
const wrongTotpCode =
  "Wrong code. Enter the code your authenticator app shows now.";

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
  codeOnceAsked: () => string | Promise<string>,
) {
  await enterPassword(page, credentials);
  const code = page.getByLabel("Authentication code");
  await expect(code).toBeVisible();
  await code.fill(await codeOnceAsked());
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
}

async function signOut(page: Page) {
  await page.goto("/");
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");
}

async function openTwoFactor(page: Page) {
  await page.goto("/settings/account/security");
  return page.getByRole("region", { name: "Two-factor authentication" });
}

async function startTurningOn(page: Page, section: Locator, password: string) {
  await section.getByRole("button", { name: "Turn on", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Turn on two-factor authentication",
  });
  await dialog.getByLabel("Password").fill(password);
  await dialog.getByRole("button", { name: "Continue" }).click();
  return dialog;
}

async function shownSetupKey(dialog: Locator) {
  const key = dialog.getByRole("figure", { name: "Setup key" }).locator("code");
  return (await key.textContent()) ?? "";
}

function shownRecoveryCodes(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Save your recovery codes" });
  return {
    dialog,
    codes: dialog
      .getByRole("list", { name: "Recovery codes" })
      .getByRole("listitem"),
  };
}

const groupedRecoveryCode = /^[a-z2-7]{5}-[a-z2-7]{5}$/;

async function fitsSideways(locator: Locator) {
  return locator.evaluate(
    (element) => element.scrollWidth <= element.clientWidth,
  );
}

test("regenerating after two-factor authentication is turned off elsewhere shows it is off", async ({
  page,
}) => {
  const reader = await newPerson();
  const { authenticator, recoveryCodes } = await turnOnTwoFactor(reader);
  await signInWithCode(page, reader.credentials, async () => {
    const code = recoveryCodes[0];
    if (!code) throw new Error("Expected a recovery code");
    return code;
  });
  const section = await openTwoFactor(page);
  await section
    .getByRole("button", { name: "Regenerate recovery codes" })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Regenerate recovery codes",
  });
  const code = recoveryCodes[1];
  if (!code) throw new Error("Expected a second recovery code");
  await reader.api.request(disableTotpRoute, { body: { code } });
  await dialog.getByLabel("6-digit code").fill(authenticator.wrongCode());
  await dialog.getByRole("button", { name: "Regenerate" }).click();
  await expect(
    dialog.getByText("Two-factor authentication is off."),
  ).toBeVisible();
  await expect(dialog.getByText(wrongTotpCode)).toHaveCount(0);
  await expect(dialog.getByLabel("6-digit code")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(section.getByText("Off", { exact: true })).toBeVisible();
  await expect(section.getByRole("button", { name: "Turn on" })).toBeFocused();
});

test("settings dialogs can be cancelled on their editable steps", async ({
  page,
}) => {
  const reader = await newPerson();
  await signIn(page, reader.credentials);
  const section = await openTwoFactor(page);
  await section.getByRole("button", { name: "Turn on" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  dialog = await startTurningOn(page, section, reader.credentials.password);
  await expect(dialog.getByLabel("6-digit code")).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await turnOnTwoFactor(reader);
  await page.reload();
  for (const name of ["Regenerate recovery codes", "Turn off"]) {
    await section.getByRole("button", { name }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Cancel" })
      .click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
});

test("submitting and cancelling in the same task keeps recovery codes visible", async ({
  page,
}) => {
  const reader = await newPerson();
  await signIn(page, reader.credentials);
  const section = await openTwoFactor(page);
  const dialog = await startTurningOn(
    page,
    section,
    reader.credentials.password,
  );
  const authenticator = authenticatorFor(await shownSetupKey(dialog));
  await dialog.getByLabel("6-digit code").fill(await authenticator.nextCode());
  await dialog.locator("form").evaluate((form: HTMLFormElement) => {
    const cancel = form.querySelector('button[type="button"]') as {
      click: () => void;
    } | null;
    if (!cancel) throw new Error("Cancel button missing");
    form.requestSubmit();
    cancel.click();
  });
  await expect(shownRecoveryCodes(page).codes).toHaveCount(10);
});

test("a person turns on two-factor authentication with a code from the shown setup key, signs out, and signs in with a fresh code", async ({
  page,
}) => {
  const reader = await newPerson();
  await signIn(page, reader.credentials);
  const section = await openTwoFactor(page);
  await expect(
    page.getByRole("main").getByRole("heading", { level: 2 }),
  ).toHaveText([
    "Sign-in methods",
    "Two-factor authentication",
    "Authorized applications",
  ]);
  await expect(section).toContainText(
    "Add a code from an authenticator app to your password sign-in.",
  );
  await expect(section).toContainText("Authenticator app");
  await expect(section.getByText("Off", { exact: true })).toBeVisible();

  await section.getByRole("button", { name: "Turn on", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Turn on two-factor authentication",
  });
  await expect(dialog).toHaveAccessibleDescription(
    "Enter your password to continue.",
  );
  const password = dialog.getByLabel("Password");
  await expect(password).toBeFocused();
  await password.fill(reader.credentials.password);
  await dialog.getByRole("button", { name: "Continue" }).click();

  const code = dialog.getByLabel("6-digit code");
  await expect(code).toBeFocused();
  await expect(dialog).toContainText(
    "Scan the QR code with your authenticator app, or enter the setup key by hand. Then enter the 6-digit code the app shows.",
  );
  await expect(
    dialog.getByRole("img", { name: "QR code for your authenticator app" }),
  ).toBeVisible();
  const setupKey = await shownSetupKey(dialog);
  expect(
    /^[A-Z2-7]{4}( [A-Z2-7]{4}){7}$/.test(setupKey),
    "the setup key shows in eight groups of four base32 characters",
  ).toBe(true);
  const copySetupKey = dialog.getByRole("button", { name: "Copy setup key" });
  await copySetupKey.click();
  await expect(copySetupKey).toHaveText("Copied");
  expect(
    (await page.evaluate<string>("navigator.clipboard.readText()")) ===
      setupKey.replaceAll(" ", ""),
    "the copied setup key is the shown one without spaces",
  ).toBe(true);
  const authenticator = authenticatorFor(setupKey);
  await code.fill(await authenticator.nextCode());
  await dialog.getByRole("button", { name: "Turn on" }).click();

  const saved = shownRecoveryCodes(page);
  await expect(saved.dialog).toHaveAccessibleDescription(
    "Each recovery code signs you in once if you lose your authenticator app. You will not see them again.",
  );
  await expect(saved.codes).toHaveCount(10);
  await expect(
    saved.dialog.getByRole("button", { name: "Cancel" }),
  ).toHaveCount(0);
  const codes = await saved.codes.allTextContents();
  expect(codes.every((each) => groupedRecoveryCode.test(each))).toBe(true);
  const copyRecoveryCodes = saved.dialog.getByRole("button", {
    name: "Copy recovery codes",
  });
  await copyRecoveryCodes.click();
  await expect(copyRecoveryCodes).toHaveText("Copied");
  expect(
    (await page.evaluate<string>("navigator.clipboard.readText()")) ===
      codes.join("\n"),
    "the copied text is the shown codes, one per line",
  ).toBe(true);
  const downloading = page.waitForEvent("download");
  await saved.dialog.getByRole("button", { name: "Download" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("resolay-recovery-codes.txt");
  expect(
    (await readFile(await download.path(), "utf8")) ===
      `Resolay recovery codes\n\n${codes.join("\n")}\n`,
    "the downloaded file holds a heading and the shown codes, one per line",
  ).toBe(true);
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  await expect(saved.dialog).toBeVisible();
  await saved.dialog
    .getByRole("button", { name: "I saved my recovery codes" })
    .click();
  await expect(saved.dialog).toHaveCount(0);

  await expect(section).toContainText("Turned on");
  await expect(section).toContainText("10 recovery codes left");
  await expect(
    section.getByRole("button", { name: "Regenerate recovery codes" }),
  ).toBeFocused();
  await expect(
    section.getByRole("button", { name: "Turn off", exact: true }),
  ).toBeVisible();

  await signOut(page);
  await signInWithCode(page, reader.credentials, () =>
    authenticator.nextCode(),
  );
});

test("the turn-on dialog refuses a wrong password, and a setup the server no longer accepts starts again from the password", async ({
  page,
}) => {
  const reader = await newPerson();
  await signIn(page, reader.credentials);
  const section = await openTwoFactor(page);
  const dialog = await startTurningOn(page, section, "not the password");
  const password = dialog.getByLabel("Password");
  await expect(password).toHaveAccessibleDescription("Wrong password.");
  await password.fill(reader.credentials.password);
  await password.press("Enter");
  const firstKey = await shownSetupKey(dialog);

  await page.route("**/api/v1/me/totp", (route) =>
    route.request().method() === "PUT"
      ? route.fallback({
          postData: JSON.stringify({
            ...route.request().postDataJSON(),
            enrollmentToken: "expired",
          }),
        })
      : route.fallback(),
  );
  const code = dialog.getByLabel("6-digit code");
  await code.fill(await authenticatorFor(firstKey).nextCode());
  await code.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText(
    "This setup expired. Start again.",
  );
  await page.unrouteAll();
  await expect(dialog.getByRole("img")).toHaveCount(0);
  await expect
    .poll(async () => ((await dialog.textContent()) ?? "").includes(firstKey), {
      message: "the expired setup key is gone",
    })
    .toBe(false);
  await expect(dialog.getByRole("button")).toHaveText(["Start again"]);
  await expect(
    dialog.getByRole("button", { name: "Start again" }),
  ).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel("Password")).toBeFocused();
  await dialog.getByLabel("Password").fill(reader.credentials.password);
  await dialog.getByRole("button", { name: "Continue" }).click();
  const secondKey = await shownSetupKey(dialog);
  expect(secondKey === firstKey, "the new setup key is the expired one").toBe(
    false,
  );
  await code.fill(await authenticatorFor(secondKey).nextCode());
  await code.press("Enter");
  await expect(shownRecoveryCodes(page).codes).toHaveCount(10);
});

test("two immediate submits of the code send one request, and two-factor authentication turns on", async ({
  page,
}) => {
  const reader = await newPerson();
  await signIn(page, reader.credentials);
  const section = await openTwoFactor(page);
  const dialog = await startTurningOn(
    page,
    section,
    reader.credentials.password,
  );
  const authenticator = authenticatorFor(await shownSetupKey(dialog));
  const confirmations: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/me/totp")) {
      confirmations.push(request.url());
    }
  });
  const code = dialog.getByLabel("6-digit code");
  await code.fill(await authenticator.nextCode());
  await code.evaluate((field) => {
    const { form } = field as unknown as { form: { requestSubmit(): void } };
    form.requestSubmit();
    form.requestSubmit();
  });
  await expect(shownRecoveryCodes(page).codes).toHaveCount(10);
  expect(confirmations).toHaveLength(1);
});

test("turning on after another session already did says it is already on, Continue closes the dialog, and the row then shows it on", async ({
  page,
}) => {
  const reader = await newPerson();
  await signIn(page, reader.credentials);
  const section = await openTwoFactor(page);
  const dialog = await startTurningOn(
    page,
    section,
    reader.credentials.password,
  );
  const authenticator = authenticatorFor(await shownSetupKey(dialog));
  await turnOnTwoFactor(reader);

  await dialog.getByLabel("6-digit code").fill(await authenticator.nextCode());
  await dialog.getByRole("button", { name: "Turn on" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Two-factor authentication is already on.",
  );
  await expect(dialog.getByRole("img")).toHaveCount(0);
  await expect(dialog.getByRole("button")).toHaveText(["Continue"]);
  await expect(dialog.getByRole("button", { name: "Continue" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(section).toContainText("10 recovery codes left");
});

test("giving the password after another session turned it on says it is already on with one Continue button, which closes the dialog", async ({
  page,
}) => {
  const reader = await newPerson();
  await signIn(page, reader.credentials);
  const section = await openTwoFactor(page);
  await expect(section.getByText("Off", { exact: true })).toBeVisible();
  await turnOnTwoFactor(reader);
  await page.route("**/api/v1/me/totp", (route) =>
    route.request().method() === "GET" ? route.abort() : route.fallback(),
  );

  const dialog = await startTurningOn(
    page,
    section,
    reader.credentials.password,
  );
  await expect(dialog.getByRole("alert")).toHaveText(
    "Two-factor authentication is already on.",
  );
  await expect(dialog.getByRole("button")).toHaveText(["Continue"]);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(section).toContainText("Turned on");
  await expect(section.getByText(/recovery codes? left/)).toHaveCount(0);
  await expect(section.getByText("Off", { exact: true })).toHaveCount(0);
  await page.unrouteAll();
  await page.reload();
  await expect(section).toContainText("10 recovery codes left");
});

test("regenerating refuses a wrong code and refocuses the field, survives Escape, Back and a resize across the sidebar breakpoint while the answer is on its way, warns before a reload once the ten new recovery codes show, and an old recovery code no longer signs in", async ({
  page,
}) => {
  const reader = await newPerson();
  const { authenticator, recoveryCodes } = await turnOnTwoFactor(reader);
  const [usedToSignIn = "", old = ""] = recoveryCodes;
  await signInWithCode(page, reader.credentials, () => usedToSignIn);
  const section = await openTwoFactor(page);
  await expect(section).toContainText("9 recovery codes left");
  await page.getByRole("link", { name: "Notifications" }).click();
  await expect(page).toHaveURL("/settings/account/notifications");
  await expect(
    page.getByRole("heading", { name: "Notifications", level: 1 }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Security & access" }).click();
  await expect(section).toContainText("9 recovery codes left");

  await section
    .getByRole("button", { name: "Regenerate recovery codes" })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Regenerate recovery codes",
  });
  await expect(dialog).toHaveAccessibleDescription(
    "Your current recovery codes stop working.",
  );
  const code = dialog.getByLabel("6-digit code");
  await expect(code).toBeFocused();
  await code.fill(authenticator.wrongCode());
  await code.press("Enter");
  await expect(dialog.locator('[aria-live="polite"]')).toHaveText(
    wrongTotpCode,
  );
  await expect(code).toHaveAccessibleDescription(wrongTotpCode);
  await expect(code).toHaveAttribute("aria-invalid", "true");
  await expect(code).toBeFocused();
  await dialog.getByRole("button", { name: "Regenerate" }).click();
  await expect(code).toBeFocused();
  const answerReleased = Promise.withResolvers<void>();
  await page.route("**/api/v1/me/totp/recovery-codes", async (route) => {
    const response = await fetchFromItsOwnAddress(route, page.context());
    await answerReleased.promise;
    await route.fulfill({ response });
  });
  await code.fill(await authenticator.nextCode());
  await dialog.getByRole("button", { name: "Regenerate" }).click();
  await expect(
    dialog.getByRole("button", { name: "Regenerate" }),
  ).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await goBackAndBeReturned(page);
  await expect(page).toHaveURL("/settings/account/security");
  await expect(dialog).toBeVisible();
  const wide = page.viewportSize();
  await resizeApp(page, { width: 390, height: 844 });
  await expect(page.locator("header.sticky")).toBeVisible();
  await expect(dialog).toBeVisible();
  answerReleased.resolve();
  await expect(shownRecoveryCodes(page).codes).toHaveCount(10);
  await expect(page.getByLabel("6-digit code")).toHaveCount(0);
  await expect(
    shownRecoveryCodes(page).dialog.getByRole("button", { name: "Cancel" }),
  ).toHaveCount(0);
  if (wide) await resizeApp(page, wide);
  await expect(shownRecoveryCodes(page).codes).toHaveCount(10);
  await goBackAndBeReturned(page);
  await expect(page).toHaveURL("/settings/account/security");
  await expect(shownRecoveryCodes(page).codes).toHaveCount(10);
  const leaving = page.waitForEvent("dialog");
  void page.evaluate("location.reload()").catch(() => {});
  const warning = await leaving;
  expect(warning.type()).toBe("beforeunload");
  await warning.dismiss();

  const saved = shownRecoveryCodes(page);
  await expect(saved.codes).toHaveCount(10);
  const fresh = await saved.codes.allTextContents();
  expect(fresh.every((each) => groupedRecoveryCode.test(each))).toBe(true);
  expect(
    fresh.some((each) => recoveryCodes.includes(each.replace("-", ""))),
  ).toBe(false);
  await saved.dialog
    .getByRole("button", { name: "I saved my recovery codes" })
    .click();
  await expect(section).toContainText("10 recovery codes left");

  await expect(
    signedInApi({ ...reader.credentials, code: old }),
  ).rejects.toMatchObject({ slug: "invalid-credentials" });
  await signedInApi({ ...reader.credentials, code: fresh[0] ?? "" });
});

const backThenTheHeldPageReturning = `new Promise((returned) => {
  let traversals = 0;
  addEventListener("popstate", function traversed() {
    traversals += 1;
    if (traversals < 2) return;
    removeEventListener("popstate", traversed);
    returned();
  });
  history.back();
})`;

async function goBackAndBeReturned(page: Page) {
  await page.evaluate(backThenTheHeldPageReturning);
}

const escapesAsTheRecoveryCodesLand = `(() => {
  const sendRequest = window.fetch;
  const pressEscape = () =>
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  window.fetch = async (...request) => {
    const response = await sendRequest(...request);
    const url = String(request[0] && request[0].url ? request[0].url : request[0]);
    if (response.ok && url.endsWith("/me/totp/recovery-codes")) {
      const everyMicrotask = (left) => {
        pressEscape();
        if (left > 0) queueMicrotask(() => everyMicrotask(left - 1));
      };
      everyMicrotask(50);
      const tasks = new MessageChannel();
      let tasksLeft = 20;
      tasks.port1.onmessage = () => {
        pressEscape();
        if (--tasksLeft > 0) tasks.port2.postMessage(null);
      };
      tasks.port2.postMessage(null);
    }
    return response;
  };
})()`;

test("Escape pressed at every moment between the answer landing and the recovery codes showing does not dismiss them", async ({
  page,
}) => {
  const reader = await newPerson();
  const { authenticator, recoveryCodes } = await turnOnTwoFactor(reader);
  await page.addInitScript(escapesAsTheRecoveryCodesLand);
  await signInWithCode(page, reader.credentials, () => recoveryCodes[0] ?? "");
  const section = await openTwoFactor(page);
  await section
    .getByRole("button", { name: "Regenerate recovery codes" })
    .click();
  const code = page.getByLabel("6-digit code");
  await code.fill(await authenticator.nextCode());
  await code.press("Enter");
  await expect(shownRecoveryCodes(page).codes).toHaveCount(10);
});

test("turning off refuses a wrong code in the dialog, takes a current code, and then the person signs in with the password alone", async ({
  page,
}) => {
  const reader = await newPerson();
  const { authenticator, recoveryCodes } = await turnOnTwoFactor(reader);
  await signInWithCode(page, reader.credentials, () => recoveryCodes[0] ?? "");
  const section = await openTwoFactor(page);

  await section.getByRole("button", { name: "Turn off", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Turn off two-factor authentication",
  });
  await expect(dialog).toHaveAccessibleDescription(
    "The second-factor requirement and your recovery codes will be removed.",
  );
  const code = dialog.getByLabel("Authentication code");
  await expect(code).toBeFocused();
  await expect(code).toHaveAccessibleDescription(
    "The 6-digit code from your authenticator app, or a recovery code.",
  );
  await code.fill(authenticator.wrongCode());
  await code.press("Enter");
  await expect(code).toHaveAccessibleDescription(
    "Wrong code. Enter a current code or an unused recovery code.",
  );
  await code.fill(await authenticator.nextCode());
  await code.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(section.getByText("Off", { exact: true })).toBeVisible();
  await expect(
    section.getByRole("button", { name: "Turn on", exact: true }),
  ).toBeFocused();

  await signOut(page);
  await signIn(page, reader.credentials);
});

test("at 390 pixels wide the QR code, the setup key and the recovery codes fit the dialog without scrolling sideways", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const reader = await newPerson();
  await signIn(page, reader.credentials);
  const section = await openTwoFactor(page);
  await expect(section).toBeVisible();
  await expectNoHorizontalScroll(page);
  const dialog = await startTurningOn(
    page,
    section,
    reader.credentials.password,
  );
  const qr = dialog.getByRole("img", {
    name: "QR code for your authenticator app",
  });
  await expect(qr).toBeVisible();
  const box = await qr.boundingBox();
  expect(box !== null && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  expect(await fitsSideways(dialog)).toBe(true);
  await expectNoHorizontalScroll(page);

  const authenticator = authenticatorFor(await shownSetupKey(dialog));
  await dialog.getByLabel("6-digit code").fill(await authenticator.nextCode());
  await dialog.getByRole("button", { name: "Turn on" }).click();
  const saved = shownRecoveryCodes(page);
  await expect(saved.codes).toHaveCount(10);
  expect(await fitsSideways(saved.dialog)).toBe(true);
  await expectNoHorizontalScroll(page);
  await saved.dialog
    .getByRole("button", { name: "I saved my recovery codes" })
    .click();
  await expect(section).toContainText("10 recovery codes left");
  await expectNoHorizontalScroll(page);
});

test("an admin resets a member's two-factor authentication from Members, the row then shows it off and offers no reset, and the member signs in with the password alone", async ({
  page,
  browser,
}) => {
  const reader = await newPerson();
  await turnOnTwoFactor(reader);
  const name = reader.user.displayName;
  await signIn(page, admin);
  await page.goto("/settings/admin/members");
  const table = page.getByRole("table", { name: "Members" });
  const row = table.getByRole("row").filter({
    has: page.getByText(reader.user.email, { exact: true }),
  });
  const twoFactor = row.locator("td:nth-child(4)");
  await expect(twoFactor).toHaveText("On");
  const actions = row.getByRole("button", { name: `Actions for ${name}` });

  await actions.click();
  await expect(page.getByRole("menuitem")).toHaveText([
    "Change role…",
    "Suspend user…",
    "Reset two-factor authentication…",
  ]);
  await page
    .getByRole("menuitem", { name: "Reset two-factor authentication…" })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Reset two-factor authentication",
  });
  await expect(dialog).toHaveAccessibleDescription(
    `The second-factor requirement and recovery codes for ${name} will be removed.`,
  );
  const answerReleased = Promise.withResolvers<void>();
  await page.route("**/api/v1/users/*/totp", async (route) => {
    const response = await fetchFromItsOwnAddress(route, page.context());
    await answerReleased.promise;
    await route.fulfill({ response });
  });
  await page.route("**/api/v1/users?*", (route) => route.abort());
  await dialog.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  answerReleased.resolve();
  await expect(dialog).toHaveCount(0);
  await expect(twoFactor).toHaveText("Off");
  await page.unrouteAll();
  await expect(actions).toBeFocused();
  await actions.click();
  await expect(page.getByRole("menuitem")).toHaveText([
    "Change role…",
    "Suspend user…",
  ]);
  await page.keyboard.press("Escape");

  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  await signIn(await elsewhere.newPage(), reader.credentials);
  await elsewhere.close();
});

test("the break-glass admin without two-factor authentication sees a banner on every page, wide and narrow, whose link opens Security & access, and a member never sees it nor asks for its status", async ({
  page,
  browser,
}) => {
  const { project } = await workspace();
  const reader = await newPerson();
  await signIn(page, admin);
  const banner = page.getByText(
    "Turn on two-factor authentication for this account.",
  );
  await expect(banner).toBeVisible();
  for (const path of [
    "/inbox",
    `/projects/${project.key}`,
    "/settings/admin/members",
  ]) {
    await page.goto(path);
    await expect(banner).toBeVisible();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/my-tasks/assigned");
  await expect(banner).toBeVisible();
  await expectNoHorizontalScroll(page);
  await banner.getByRole("link", { name: "Go to Security & access" }).click();
  await expect(
    page.getByRole("heading", { name: "Security & access", level: 1 }),
  ).toBeVisible();

  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  const memberPage = await elsewhere.newPage();
  const statusReads: string[] = [];
  memberPage.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/me/totp") {
      statusReads.push(request.url());
    }
  });
  await signIn(memberPage, reader.credentials);
  await memberPage.goto("/inbox");
  await expect(
    memberPage.getByRole("heading", { name: "Inbox" }),
  ).toBeVisible();
  await expect(
    memberPage.getByText("Turn on two-factor authentication for this account."),
  ).toHaveCount(0);
  expect(statusReads).toEqual([]);
  await elsewhere.close();
});

test("the break-glass banner appears with the first inbox content", async ({
  page,
}) => {
  await installApiSession(page, await signedInApi(admin));
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 60_000);
  const bannerText = "Turn on two-factor authentication for this account.";
  await page.addInitScript((text) => {
    const observer = new MutationObserver(() => {
      if (document.querySelector("main h1")?.textContent?.trim() !== "Inbox")
        return;
      document.documentElement.dataset.inboxFirstRender = String(
        document.body.textContent?.includes(text) ?? false,
      );
      observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  }, bannerText);
  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/v1/me/totp", async (route) => {
    asked.resolve();
    await release.promise;
    await route.fallback();
  });
  const reads = ["projects", "actors", "favorites", "notifications"].map(
    (path) =>
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/api/v1/${path}` &&
          response.ok(),
      ),
  );
  const opening = page.goto("/inbox");
  const heading = page.getByRole("heading", { name: "Inbox", exact: true });
  await Promise.all([
    asked.promise,
    ...reads.map(async (read) => (await read).finished()),
  ]);
  try {
    expect(await heading.count(), "Inbox before the TOTP answer").toBe(0);
  } finally {
    release.resolve();
  }
  await opening;
  await expect(heading).toBeVisible();
  await expect(page.getByText(bannerText)).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute(
    "data-inbox-first-render",
    "true",
  );
});

test.describe("sign-in request", () => {
  test.use({ serviceWorkers: "block" });

  test("after the password, the code field has focus; a wrong code is refused with the same error as a wrong password, Back keeps the email and moves focus to the password, and Enter with the right code signs in while Back is disabled", async ({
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
    await expect(page.getByLabel("Email")).toHaveValue(
      reader.credentials.email,
    );
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByLabel("Password")).toBeFocused();
    await page.getByLabel("Password").fill(reader.credentials.password);
    await page.getByLabel("Password").press("Enter");
    await expect(code).toBeFocused();
    const answerReleased = Promise.withResolvers<void>();
    let routeReached = false;
    await page.route("**/api/v1/auth/login", async (route) => {
      routeReached = true;
      const response = await fetchFromItsOwnAddress(route, page.context());
      await answerReleased.promise;
      await route.fulfill({ response });
    });
    await code.fill(await authenticator.nextCode());
    await code.press("Enter");
    await expect(page.getByRole("button", { name: "Back" })).toBeDisabled();
    await expect.poll(() => routeReached).toBe(true);
    answerReleased.resolve();
    await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  });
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

  await signInWithCode(page, reader.credentials, () => typed);
  await signOut(page);

  await enterPassword(page, reader.credentials);
  await page.getByLabel("Authentication code").fill(typed);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText(wrongCredentials);
  await expect(page).toHaveURL(/\/sign-in/);
});
