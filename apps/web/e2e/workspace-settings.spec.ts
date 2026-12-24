import {
  createTaskRoute,
  getWorkspaceRoute,
  updateWorkspaceRoute,
} from "@resolay/schema";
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
  auditRetentionDays: 90,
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
  await expect(page).toHaveURL("/settings/admin/workspace");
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

test("only a valid audit log retention shorter than the stored one asks for confirmation, a cancelled, unchecked or repeated save sends nothing, and the audit log and app connections load again after the change", async ({
  page,
}) => {
  await withDefaultsRestored(async (api) => {
    const { project } = await workspace();
    const body = { projectId: project.id, title: "Parse the fixtures" };
    const { task } = await api.request(createTaskRoute, { body });
    await signIn(page, admin);
    await page.goto(`/tasks/${task.identifier}`);
    const loadAppConnections = async () => {
      const loaded = answered(page, "GET", /\/connection-events$/);
      await page.getByText("App connections", { exact: true }).click();
      await loaded;
    };
    await loadAppConnections();
    const nav = await openSettings(page);
    await nav.getByRole("link", { name: "Audit log" }).click();
    await expect(page.getByText("Entries are kept for 90 days.")).toBeVisible();
    await nav.getByRole("link", { name: "Workspace", exact: true }).click();
    const section = page.getByRole("region", { name: "Audit log retention" });
    const days = section.getByLabel("Days");
    const dialog = page.getByRole("dialog", {
      name: "Shorten audit log retention?",
    });
    const path = "**/api/v1/workspace";
    const sent: unknown[] = [];
    page.on("request", (request) => {
      if (request.method() === "PATCH")
        sent.push(request.postDataJSON().auditRetentionDays);
    });
    await expect(section).toContainText(
      "A shorter time hides older entries at once. The next hourly cleanup deletes them, and this cannot be undone.",
    );

    await days.fill("0");
    expect((await save(page, section)).status()).toBe(400);

    const raised = { auditRetentionDays: 365 };
    await api.request(updateWorkspaceRoute, { body: raised });
    await days.fill("200");
    await section.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toContainText("older than 200 days");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(days).toBeFocused();

    await page.route(path, (route) => route.fulfill({ status: 500 }));
    await days.press("Enter");
    await expect(section.getByRole("alert")).toBeVisible({ timeout: 10_000 });
    await page.unroute(path);
    await days.fill("400");
    expect((await save(page, section)).status()).toBe(200);

    const held = Promise.withResolvers<void>();
    await page.route(path, async (route) => {
      if (route.request().method() === "PATCH") await held.promise;
      await route.continue();
    });
    await days.fill("1");
    await days.press("Enter");
    await dialog.getByRole("button", { name: "Shorten retention" }).click();
    await expect(days).toBeFocused();
    await days.press("Enter");
    const saved = answered(page, "PATCH", /\/workspace$/);
    held.resolve();
    expect((await saved).status()).toBe(200);
    expect(sent).toEqual([0, 400, 1]);

    await nav.getByRole("link", { name: "Audit log" }).click();
    await expect(page.getByText("Entries are kept for 1 day.")).toBeVisible();
    await expect(page.getByText("auditRetentionChange").first()).toBeVisible();
    await nav.getByRole("link", { name: "Back to app" }).click();
    await loadAppConnections();
    await page.route(path, (route) => route.fulfill({ status: 500 }));
    await page.goto("/settings/admin/audit-log");
    await expect(page.getByRole("table", { name: "Audit log" })).toBeVisible();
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
    editor.getByRole("checkbox", { name: "Done" }),
  ).not.toBeChecked();
});
