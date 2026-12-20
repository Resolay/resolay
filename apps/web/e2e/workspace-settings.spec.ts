import { getWorkspaceRoute, updateWorkspaceRoute } from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { answered } from "./api.ts";
import { admin, workspaceName } from "./instance.ts";
import { workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { openSettings } from "./workspace-menu.ts";

const defaults = {
  name: workspaceName,
  agentGuidance: null,
  eventRetentionDays: 90,
};

async function withDefaultsRestored(run: (api: Client) => Promise<void>) {
  const { api } = await workspace();
  try {
    await run(api);
  } finally {
    await api.request(updateWorkspaceRoute, { body: defaults });
  }
}

async function openWorkspaceSettings(page: Page) {
  await signIn(page, admin);
  const nav = await openSettings(page);
  await nav.getByRole("link", { name: "Workspace", exact: true }).click();
  await expect(page).toHaveURL("/settings/workspace");
  await expect(
    page.getByRole("heading", { name: "Workspace", level: 1 }),
  ).toBeVisible();
  return nav;
}

async function save(page: Page, within: Locator, button = "Save") {
  const saved = answered(page, "PATCH", /^\/api\/v1\/workspace$/);
  await within.getByRole("button", { name: button }).click();
  return saved;
}

test("an admin renames the workspace and the sidebar shows the new name", async ({
  page,
}) => {
  await withDefaultsRestored(async (api) => {
    const nav = await openWorkspaceSettings(page);
    const form = page.getByRole("form", { name: "Name" });
    await form.getByLabel("Name").fill("Acme Research");
    expect((await save(page, form)).status()).toBe(200);
    expect(await api.request(getWorkspaceRoute)).toMatchObject({
      name: "Acme Research",
    });

    await nav.getByRole("link", { name: "Back to app" }).click();
    await expect(
      page.getByRole("button", { name: "Acme Research", exact: true }),
    ).toBeVisible();
  });
});

test("an admin saves agent guidance, sees it after a reload, and Clear removes it", async ({
  page,
}) => {
  await withDefaultsRestored(async (api) => {
    await openWorkspaceSettings(page);
    const section = page.getByRole("region", { name: "Agent guidance" });
    const editor = section.getByRole("textbox", { name: "Guidance" });
    await expect(section.getByRole("button", { name: "Clear" })).toHaveCount(0);
    await editor.click();
    await page.keyboard.type("Run the tests before asking for review.");
    expect((await save(page, section)).status()).toBe(200);
    expect(await api.request(getWorkspaceRoute)).toMatchObject({
      agentGuidance: "Run the tests before asking for review.",
    });

    await page.reload();
    await expect(editor).toHaveText("Run the tests before asking for review.");
    const cleared = await save(page, section, "Clear");
    expect(cleared.request().postDataJSON()).toEqual({
      agentGuidance: null,
    });
    await expect(editor).toHaveText("");
    await expect(section.getByRole("button", { name: "Clear" })).toHaveCount(0);
    expect(await api.request(getWorkspaceRoute)).toMatchObject({
      agentGuidance: null,
    });
  });
});

test("event retention of 0 days is refused with a visible error and nothing changes, and 30 days saves", async ({
  page,
}) => {
  await withDefaultsRestored(async (api) => {
    await openWorkspaceSettings(page);
    const section = page.getByRole("region", { name: "Event retention" });
    const days = section.getByLabel("Days");
    await expect(days).toHaveValue("90");

    await days.fill("0");
    expect((await save(page, section)).status()).toBe(400);
    await expect(days).toHaveAttribute("aria-invalid", "true");
    await expect(
      section.getByText("Use a whole number of days from 1 to 3650."),
    ).toBeVisible();
    expect(await api.request(getWorkspaceRoute)).toMatchObject({
      eventRetentionDays: 90,
    });

    await days.fill("30");
    expect((await save(page, section)).status()).toBe(200);
    await expect(days).not.toHaveAttribute("aria-invalid");
    expect(await api.request(getWorkspaceRoute)).toMatchObject({
      eventRetentionDays: 30,
    });
  });
});

test("guidance does not toggle a checklist with Control or Command Enter", async ({
  page,
}) => {
  await openWorkspaceSettings(page);
  const editor = page.getByRole("textbox", { name: "Guidance" });
  await editor.click();
  await page.keyboard.type("[] item");
  await editor.press("ControlOrMeta+Enter");
  await expect(
    editor.getByRole("checkbox", { name: "item", exact: true }),
  ).not.toBeChecked();
});
