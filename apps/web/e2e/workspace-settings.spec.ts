import {
  createTaskRoute,
  getWorkspaceRoute,
  updateUserRoute,
  updateWorkspaceRoute,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { admin, workspaceName } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { openSettings } from "./workspace-menu.ts";

const defaults = {
  name: workspaceName,
  agentGuidance: null,
  eventRetentionDays: 90,
  auditRetentionDays: 90,
  teamCreation: "everyone",
} as const;

type SessionApi = Parameters<typeof openSignedIn>[1];

async function withDefaultsRestored(run: (api: SessionApi) => Promise<void>) {
  const { api } = await workspace();
  try {
    await run(api);
  } finally {
    await api.request(updateWorkspaceRoute, { body: defaults });
  }
}

async function openWorkspaceSettings(page: Page, api?: SessionApi) {
  if (api) await openSignedIn(page, api);
  else await signIn(page, admin);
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

async function expectTeamCreation(page: Page, offered: boolean) {
  const count = offered ? 1 : 0;
  await expect(
    page.getByRole("button", { name: "Teams", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Create team" })).toHaveCount(
    count,
  );
  await page.getByRole("button", { name: "Command menu" }).click();
  await expect(
    page.getByRole("option", { name: "Create new task" }),
  ).toBeVisible();
  await expect(page.getByRole("option", { name: "Create team" })).toHaveCount(
    count,
  );
  await page.keyboard.press("Escape");
}

test("an admin renames the workspace and the sidebar shows the new name", async ({
  page,
}) => {
  await withDefaultsRestored(async (api) => {
    const nav = await openWorkspaceSettings(page, api);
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
    await openWorkspaceSettings(page, api);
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

test("with Admins only, a member has no way to create a team in the sidebar or the command menu while an admin has both, and Everyone brings them back", async ({
  page,
  browser,
}) => {
  await withDefaultsRestored(async (api) => {
    const { project } = await workspace();
    const reader = await newReader(api, project);
    const nav = await openWorkspaceSettings(page, api);
    const section = page.getByRole("region", { name: "Team creation" });
    const choice = section.getByLabel("Who can create teams");
    await expect(choice).toHaveValue("everyone");
    await choice.selectOption("Admins only");
    expect((await save(page, section)).status()).toBe(200);
    await page.reload();
    await expect(choice).toHaveValue("admins");
    await nav.getByRole("link", { name: "Back to app" }).click();
    await expectTeamCreation(page, true);

    const context = await browser.newContext();
    try {
      const member = await context.newPage();
      const known = answered(member, "GET", /^\/api\/v1\/workspace$/);
      await openSignedIn(member, reader.api);
      expect(await (await known).json()).toMatchObject({
        teamCreation: "admins",
      });
      await expectTeamCreation(member, false);

      await api.request(updateWorkspaceRoute, {
        body: { teamCreation: "everyone" },
      });
      await member.reload();
      await expectTeamCreation(member, true);
    } finally {
      await context.close();
    }
  });
});

for (const { lost, role } of [
  { lost: "the setting changes to Admins only", role: "member" },
  { lost: "the person stops being an admin", role: "admin" },
] as const) {
  test(`when ${lost} while Create team is open, the refusal shows and the button and the command go away`, async ({
    page,
  }) => {
    await withDefaultsRestored(async (api) => {
      const { project } = await workspace();
      const reader = await newReader(api, project);
      const params = { id: reader.user.id };
      const adminsOnly = { body: { teamCreation: "admins" } } as const;
      if (role === "admin") {
        await api.request(updateUserRoute, { params, body: { role } });
        await api.request(updateWorkspaceRoute, adminsOnly);
      }
      await openSignedIn(page, reader.api);
      await page.getByRole("button", { name: "Create team" }).click();
      const dialog = page.getByRole("dialog", { name: "Create team" });
      await dialog.getByLabel("Name").fill("Late team");
      await dialog.getByLabel("Key").fill("LATE");
      if (role === "admin") {
        await api.request(updateUserRoute, {
          params,
          body: { role: "member" },
        });
      } else {
        await api.request(updateWorkspaceRoute, adminsOnly);
      }
      const refused = answered(page, "POST", /^\/api\/v1\/projects$/);
      await dialog.getByRole("button", { name: "Create team" }).click();
      expect((await refused).status()).toBe(403);
      await expect(dialog.getByRole("alert")).toHaveText(
        "Only workspace admins can create teams",
      );
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expectTeamCreation(page, false);
    });
  });
}

test("event retention of 0 days is refused with a visible error and nothing changes, and 30 days saves", async ({
  page,
}) => {
  await withDefaultsRestored(async (api) => {
    await openWorkspaceSettings(page, api);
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

test("every valid audit log retention, longer or shorter, asks for confirmation, a cancelled or repeated save sends nothing, and the audit log and app connections load again after the change", async ({
  page,
}) => {
  await withDefaultsRestored(async (api) => {
    const { project } = await workspace();
    const body = { projectId: project.id, title: "Parse the fixtures" };
    const { task } = await api.request(createTaskRoute, { body });
    await openSignedIn(page, api, `/tasks/${task.identifier}`);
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
      name: "Change audit log retention?",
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

    await days.fill("200");
    await section.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toContainText("are kept for 200 days.");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(days).toBeFocused();
    await expect(days).not.toHaveAttribute("aria-invalid");

    const held = Promise.withResolvers<void>();
    await page.route(path, async (route) => {
      if (route.request().method() === "PATCH") await held.promise;
      await route.continue();
    });
    await days.fill("1");
    await days.press("Enter");
    await dialog.getByRole("button", { name: "Change retention" }).click();
    await expect(days).toBeFocused();
    await days.press("Enter");
    const saved = answered(page, "PATCH", /\/workspace$/);
    held.resolve();
    expect((await saved).status()).toBe(200);
    expect(sent).toEqual([0, 1]);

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

test("a reload warns while a workspace save is pending and succeeds after its answer", async ({
  page,
}) => {
  await withDefaultsRestored(async (api) => {
    await openWorkspaceSettings(page, api);
    const form = page.getByRole("form", { name: "Name" });
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/api/v1/workspace", async (route) => {
      if (route.request().method() === "PATCH") {
        arrived.resolve();
        await release.promise;
      }
      await route.continue();
    });
    await form.getByLabel("Name").fill("Pending workspace");
    await form.getByRole("button", { name: "Save" }).click();
    await arrived.promise;
    const leaving = Promise.race([
      page.waitForEvent("dialog"),
      page.waitForEvent("framenavigated").then(() => null),
    ]);
    void page.evaluate(() => location.reload()).catch(() => {});
    const warning = await leaving;
    await warning?.dismiss();
    expect(warning?.type()).toBe("beforeunload");
    const saved = answered(page, "PATCH", /^\/api\/v1\/workspace$/);
    release.resolve();
    expect((await saved).status()).toBe(200);
    await expect(form.getByRole("button", { name: "Save" })).toBeEnabled();
    const after = Promise.race([
      page.waitForEvent("dialog"),
      page.waitForEvent("framenavigated").then(() => null),
    ]);
    void page.evaluate(() => location.reload()).catch(() => {});
    const unexpected = await after;
    await unexpected?.dismiss();
    expect(unexpected).toBeNull();
    await expect(form.getByLabel("Name")).toHaveValue("Pending workspace");
  });
});

test("a failed workspace save clears the reload warning", async ({ page }) => {
  await withDefaultsRestored(async (api) => {
    await openWorkspaceSettings(page, api);
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/api/v1/workspace", async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      arrived.resolve();
      await release.promise;
      await route.fulfill({ status: 500 });
    });
    const form = page.getByRole("form", { name: "Name" });
    await form.getByLabel("Name").fill("Pending change");
    await form.getByRole("button", { name: "Save" }).click();
    await arrived.promise;
    release.resolve();
    await expect(form.getByRole("alert")).toBeVisible();
    await expect(form.getByRole("button", { name: "Save" })).toBeEnabled();
    const reloading = Promise.race([
      page.waitForEvent("dialog"),
      page.waitForEvent("framenavigated").then(() => null),
    ]);
    void page.evaluate(() => location.reload()).catch(() => {});
    const unexpected = await reloading;
    await unexpected?.dismiss();
    expect(unexpected).toBeNull();
    await expect(form.getByLabel("Name")).toHaveValue(workspaceName);
  });
});

test("a pending workspace save allows navigation inside the app", async ({
  page,
}) => {
  await withDefaultsRestored(async (api) => {
    const nav = await openWorkspaceSettings(page, api);
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/api/v1/workspace", async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      arrived.resolve();
      await release.promise;
      await route.fulfill({ status: 500 });
    });
    const form = page.getByRole("form", { name: "Name" });
    await form.getByLabel("Name").fill("Pending change");
    await form.getByRole("button", { name: "Save" }).click();
    await arrived.promise;
    const leaving = Promise.race([
      page.waitForEvent("dialog"),
      page.waitForURL("/settings/admin/audit-log").then(() => null),
    ]);
    await nav.getByRole("link", { name: "Audit log" }).click();
    const warning = await leaving;
    await warning?.dismiss();
    expect(warning).toBeNull();
    const failed = answered(page, "PATCH", /^\/api\/v1\/workspace$/);
    release.resolve();
    expect((await failed).status()).toBe(500);
  });
});
