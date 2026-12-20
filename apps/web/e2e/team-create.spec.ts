import { randomBytes } from "node:crypto";
import { createProjectRoute, updateProjectRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { admin } from "./instance.ts";
import { newReader } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

const key = () => `T${randomBytes(4).toString("hex").toUpperCase()}`;
const rule = "Use 2 to 10 uppercase letters or digits, starting with a letter.";
const taken = "Another team uses this key or used it before.";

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
  await signIn(page, reader.credentials);
  await page.getByRole("button", { name: "Create team" }).click();
  const dialog = page.getByRole("dialog", { name: "Create team" });
  const name = dialog.getByLabel("Name");
  const keyInput = dialog.getByLabel("Key");
  await name.fill("Garden team");
  await expect(keyInput).toHaveValue("GAR");
  await expect(dialog.getByText(rule)).toBeVisible();
  await keyInput.fill("1BAD");
  await expect(keyInput).toHaveAttribute("aria-invalid", "true");
  let requests = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/v1/projects"
    )
      requests++;
  });
  await dialog.getByRole("button", { name: "Create team" }).click();
  await expect(keyInput).toBeFocused();
  expect(requests).toBe(0);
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
    page.getByRole("link", { name: `Garden ${fresh}` }),
  ).toBeVisible();
  await page.getByRole("link", { name: /settings/i }).click();
  await expect(page).toHaveURL(`/teams/${fresh}/settings`);
});

test("creates a team using the keyboard from the command menu", async ({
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
  const response = page.waitForResponse(
    (result) =>
      result.request().method() === "POST" &&
      new URL(result.url()).pathname === "/api/v1/projects",
  );
  await page.keyboard.press("Enter");
  expect((await response).status()).toBe(201);
  await expect(page).toHaveURL(`/teams/${fresh}`);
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
