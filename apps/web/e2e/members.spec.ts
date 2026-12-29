import {
  archiveOutcomeRoute,
  createInviteRoute,
  createOutcomeRoute,
  createTaskRoute,
  getOutcomeRoute,
  updateUserRoute,
} from "@resolay/schema";
import { admin, serverUrl, uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import {
  expect,
  fetchFromItsOwnAddress,
  fromItsOwnAddress,
  type Locator,
  type Page,
  test,
} from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({
  ...unrecorded,
  permissions: ["clipboard-read", "clipboard-write"],
});

function suffix() {
  return uniqueSuffix(8);
}

async function openMembers(page: Page) {
  await page.goto("/settings/admin/members");
  await expect(
    page.getByRole("heading", { name: "Members", exact: true, level: 1 }),
  ).toBeVisible();
  return page.getByRole("table", { name: "Members" });
}

function rowOf(table: Locator, email: string) {
  return table.getByRole("row").filter({
    has: table.page().getByText(email, { exact: true }),
  });
}

const columns = { Role: 2, Status: 3 } as const;

function cellOf(rows: Locator, column: keyof typeof columns) {
  return rows.locator(`td:nth-child(${columns[column]})`);
}

function roleOf(row: Locator) {
  return cellOf(row, "Role");
}

function statusOf(row: Locator) {
  return cellOf(row, "Status");
}

function shownIn(table: Locator, column: keyof typeof columns) {
  return expect.poll(
    async () =>
      new Set(
        await cellOf(table.locator("tbody tr"), column).allTextContents(),
      ),
  );
}

async function openInvite(page: Page) {
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  return page.getByRole("dialog", { name: "Invite" });
}

async function chooseAction(
  page: Page,
  row: Locator,
  name: string,
  action: string,
) {
  await row.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

test("an admin invites a member and copies the link shown once, and after the person accepts it they are listed as an active member with no pending invite left", async ({
  page,
  browser,
}) => {
  const id = suffix();
  const email = `invitee-${id}@example.test`;
  await signIn(page, admin);
  const table = await openMembers(page);
  await expect(table.getByRole("columnheader")).toHaveText([
    "Name",
    "Role",
    "Status",
    "Two-factor",
    "Joined",
    "Actions",
  ]);

  const dialog = await openInvite(page);
  await dialog.getByLabel("Email", { exact: true }).fill(email);
  await expect(dialog.getByLabel("Invite as", { exact: true })).toHaveValue(
    "member",
  );
  await dialog.getByRole("button", { name: "Create invite" }).click();
  const shown = dialog.getByRole("status", { name: "Invite link" });
  await expect(shown).toContainText(
    "Copy the invite link now. You will not see it again.",
  );
  const copy = shown.getByRole("button", { name: "Copy invite link" });
  await copy.click();
  await expect(copy).toHaveText("Copied");
  const link = await page.evaluate<string>("navigator.clipboard.readText()");
  expect(link.startsWith(`${serverUrl.origin}/invite#token=`)).toBe(true);
  await expect(shown.locator("code")).toHaveText(link);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);

  const pending = rowOf(table, email);
  await expect(statusOf(pending)).toHaveText("Pending invite");
  await expect(roleOf(pending)).toHaveText("Member");

  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  await fromItsOwnAddress(elsewhere);
  const invitee = await elsewhere.newPage();
  await invitee.goto(link);
  await invitee.getByLabel("Your name").fill(`Invitee ${id}`);
  await invitee.getByLabel("Handle").fill(`invitee-${id}`);
  await invitee.getByLabel("Password").fill("a password long enough");
  await invitee.getByRole("button", { name: "Create account" }).click();
  await expect(
    invitee.getByRole("heading", { name: "My tasks" }),
  ).toBeVisible();
  await elsewhere.close();

  await page.reload();
  const joined = rowOf(table, email);
  await expect(joined).toHaveCount(1);
  await expect(joined).toContainText(`Invitee ${id}`);
  await expect(joined).toContainText(`@invitee-${id}`);
  await expect(roleOf(joined)).toHaveText("Member");
  await expect(statusOf(joined)).toHaveText("Active");
});

test("revoking an invite removes it from the list and its link stops working", async ({
  page,
  browser,
}) => {
  const { api } = await workspace();
  const email = `revoked-${suffix()}@example.test`;
  const invite = await api.request(createInviteRoute, { body: { email } });
  await openSignedIn(page, api);
  const table = await openMembers(page);
  const row = rowOf(table, email);
  await expect(statusOf(row)).toHaveText("Pending invite");

  await chooseAction(page, row, email, "Revoke invite");
  const dialog = page.getByRole("dialog", { name: "Revoke invite" });
  await expect(dialog).toContainText(
    `The invite link for ${email} stops working.`,
  );
  await dialog.getByRole("button", { name: "Revoke", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row).toHaveCount(0);

  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  await fromItsOwnAddress(elsewhere);
  const invitee = await elsewhere.newPage();
  await invitee.goto(invite.url);
  await expect(
    invitee.getByRole("heading", { name: "This invite link does not work" }),
  ).toBeVisible();
  await elsewhere.close();
});

test("suspending a person says what it ends and signs them out at once, and unsuspending lets them sign in again", async ({
  page,
  browser,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const name = reader.user.displayName;
  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  const readerPage = await elsewhere.newPage();
  await signIn(readerPage, reader.credentials);

  await signIn(page, admin);
  const table = await openMembers(page);
  const row = rowOf(table, reader.user.email);
  await expect(statusOf(row)).toHaveText("Active");

  await chooseAction(page, row, name, "Suspend user…");
  const suspend = page.getByRole("dialog", { name: "Suspend user" });
  await expect(suspend).toContainText(
    `${name} loses access immediately. Their sessions, personal API keys, and app connections end, including the connections they approved for agents, and tasks delegated to them return to their assignees.`,
  );
  await suspend.getByRole("button", { name: "Suspend", exact: true }).click();
  await expect(suspend).toHaveCount(0);
  await expect(
    row.getByRole("button", { name: `Actions for ${name}` }),
  ).toBeFocused();
  await expect(statusOf(row)).toHaveText("Suspended");

  await readerPage.goto("/inbox");
  await expect(readerPage).toHaveURL(/\/sign-in/);
  await expect(
    readerPage.getByRole("button", { name: "Sign in" }),
  ).toBeVisible();

  await row.getByRole("button", { name: `Actions for ${name}` }).click();
  await expect(page.getByRole("menuitem")).toHaveText([
    "Change role…",
    "Unsuspend user…",
  ]);
  await page.getByRole("menuitem", { name: "Unsuspend user…" }).click();
  const unsuspend = page.getByRole("dialog", { name: "Unsuspend user" });
  await expect(unsuspend).toContainText(`${name} can sign in again.`);
  await unsuspend
    .getByRole("button", { name: "Unsuspend", exact: true })
    .click();
  await expect(unsuspend).toHaveCount(0);
  await expect(statusOf(row)).toHaveText("Active");

  await signIn(readerPage, reader.credentials);
  await elsewhere.close();
});

test("the open assignments note follows the suspended person and goes away when they are unsuspended", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const first = await newReader(api, project);
  const second = await newReader(api, project);
  const leadProject = (name: string) =>
    api.request(createOutcomeRoute, {
      body: { name, leadTeamId: project.id, leadId: first.user.id },
    });
  const current = await leadProject("Open project");
  const archived = await leadProject("Archived project");
  await api.request(archiveOutcomeRoute, { params: { id: archived.id } });
  for (const { user } of [first, second]) {
    await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `Open task for ${user.displayName}`,
        assigneeId: user.id,
      },
    });
  }
  await signIn(page, admin);
  const table = await openMembers(page);
  const firstRow = rowOf(table, first.user.email);
  const secondRow = rowOf(table, second.user.email);
  const note = (name: string) =>
    page.getByText(`Still assigned to ${name} · 1 open task you can read.`);
  const suspend = async (row: Locator, name: string) => {
    await chooseAction(page, row, name, "Suspend user…");
    const dialog = page.getByRole("dialog", { name: "Suspend user" });
    await dialog.getByRole("button", { name: "Suspend", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(statusOf(row)).toHaveText("Suspended");
  };
  const unsuspend = async (row: Locator, name: string) => {
    await chooseAction(page, row, name, "Unsuspend user…");
    const dialog = page.getByRole("dialog", { name: "Unsuspend user" });
    await dialog
      .getByRole("button", { name: "Unsuspend", exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    await expect(statusOf(row)).toHaveText("Active");
  };

  const holdsUsers = (url: URL) => url.pathname === "/api/v1/users";
  let releaseUsers = () => {};
  const usersHeld = new Promise<void>((resolve) => {
    releaseUsers = resolve;
  });
  let holdingUsers = true;
  await page.route(holdsUsers, async (route) => {
    if (!holdingUsers) return route.fallback();
    await usersHeld;
    await route.continue();
  });
  const firstReread = page.waitForRequest(
    (request) =>
      request.method() === "GET" &&
      new URL(request.url()).pathname === "/api/v1/users",
  );
  await chooseAction(page, firstRow, first.user.displayName, "Suspend user…");
  const firstDialog = page.getByRole("dialog", { name: "Suspend user" });
  await expect(firstDialog).toContainText("1 open task you can read.");
  await expect(firstDialog).toContainText("Leads 2 projects you can read.");
  await firstDialog
    .getByRole("button", { name: "Suspend", exact: true })
    .click();
  await firstReread;
  await expect(firstDialog).toBeVisible();
  await expect(
    page.locator("tbody tr", { hasText: first.user.email }),
  ).toContainText("Suspended");
  await expect(note(first.user.displayName)).toBeVisible();
  await expect(
    page.getByText("Still leads 2 projects you can read."),
  ).toBeVisible();
  releaseUsers();
  await expect(firstDialog).toHaveCount(0);
  holdingUsers = false;

  await suspend(secondRow, second.user.displayName);
  await expect(note(second.user.displayName)).toBeVisible();
  await expect(
    page.getByText("Still leads 0 projects you can read."),
  ).toBeVisible();
  await expect(note(first.user.displayName)).toHaveCount(0);
  expect(
    await api.request(getOutcomeRoute, { params: { id: current.id } }),
  ).toMatchObject({
    leadId: first.user.id,
  });

  await unsuspend(firstRow, first.user.displayName);
  await expect(note(second.user.displayName)).toBeVisible();

  await unsuspend(secondRow, second.user.displayName);
  await expect(note(second.user.displayName)).toHaveCount(0);
});

test("changing a member's role to Admin lists them as an admin", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await openSignedIn(page, api);
  const table = await openMembers(page);
  const row = rowOf(table, reader.user.email);
  await expect(roleOf(row)).toHaveText("Member");

  await chooseAction(page, row, reader.user.displayName, "Change role…");
  const dialog = page.getByRole("dialog", { name: "Change role" });
  await expect(dialog).toContainText(
    "When an owner becomes an admin, or an admin a member, the app connections they approved for agents end.",
  );
  const role = dialog.getByLabel("Role", { exact: true });
  await expect(role).toHaveValue("member");
  await role.selectOption({ label: "Admin" });
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(roleOf(row)).toHaveText("Admin");

  await page.reload();
  await expect(roleOf(rowOf(table, reader.user.email))).toHaveText("Admin");
});

test("the break-glass admin's row carries a badge and the command that changes it, and offers no actions", async ({
  page,
}) => {
  await signIn(page, admin);
  const table = await openMembers(page);
  const row = rowOf(table, admin.email);
  await expect(
    row.getByText("Break-glass admin", { exact: true }),
  ).toBeVisible();
  await expect(row).toContainText(
    "Changes only through resolay-server admin transfer-break-glass.",
  );
  await expect(row.locator("code")).toHaveText(
    "resolay-server admin transfer-break-glass",
  );
  await expect(row.getByRole("button")).toHaveCount(0);
});

test("an admin's own row offers no actions, the break-glass admin's row stays locked, and other people's rows offer actions", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const promoted = await newReader(api, project);
  const other = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: promoted.user.id },
    body: { role: "admin" },
  });
  await openSignedIn(page, promoted.api);
  const table = await openMembers(page);

  const own = rowOf(table, promoted.user.email);
  await expect(roleOf(own)).toHaveText("Admin");
  await expect(own.getByRole("button")).toHaveCount(0);
  const breakGlass = rowOf(table, admin.email);
  await expect(breakGlass).toContainText("Break-glass admin");
  await expect(breakGlass.getByRole("button")).toHaveCount(0);
  await expect(
    rowOf(table, other.user.email).getByRole("button", {
      name: `Actions for ${other.user.displayName}`,
    }),
  ).toBeVisible();
});

test("search narrows the list to a person by name or email, and the role and status filters keep only the rows that match", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const member = await newReader(api, project);
  const promoted = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: promoted.user.id },
    body: { role: "admin" },
  });
  const suspended = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: suspended.user.id },
    body: { deactivated: true },
  });
  const invited = `filtered-${suffix()}@example.test`;
  await api.request(createInviteRoute, { body: { email: invited } });

  await openSignedIn(page, api);
  const table = await openMembers(page);
  const people = table.locator("tbody tr");
  const search = page.getByRole("searchbox", { name: "Search" });

  await search.fill(member.user.displayName.toLowerCase());
  await expect(people).toHaveCount(1);
  await expect(rowOf(table, member.user.email)).toBeVisible();
  await search.fill(member.user.email);
  await expect(people).toHaveCount(1);
  await expect(rowOf(table, member.user.email)).toBeVisible();
  await search.fill(`nobody-${suffix()}`);
  await expect(page.getByText("No members match.")).toBeVisible();
  await expect(table).toHaveCount(0);
  await search.clear();

  const role = page.getByLabel("Role", { exact: true });
  const status = page.getByLabel("Status", { exact: true });
  await role.selectOption({ label: "Admin" });
  await expect(rowOf(table, promoted.user.email)).toBeVisible();
  await expect(rowOf(table, member.user.email)).toHaveCount(0);
  await shownIn(table, "Role").toEqual(new Set(["Admin"]));

  await role.selectOption({ label: "All roles" });
  await status.selectOption({ label: "Pending invite" });
  await expect(rowOf(table, invited)).toBeVisible();
  await expect(rowOf(table, member.user.email)).toHaveCount(0);
  await shownIn(table, "Status").toEqual(new Set(["Pending invite"]));

  await status.selectOption({ label: "Suspended" });
  await expect(rowOf(table, suspended.user.email)).toBeVisible();
  await expect(rowOf(table, member.user.email)).toHaveCount(0);
  await shownIn(table, "Status").toEqual(new Set(["Suspended"]));
});

test("inviting the email of a person who already has an account shows the error on the Email field", async ({
  page,
}) => {
  await signIn(page, admin);
  await openMembers(page);
  const dialog = await openInvite(page);
  const email = dialog.getByLabel("Email", { exact: true });
  await email.fill(admin.email);
  await dialog.getByRole("button", { name: "Create invite" }).click();
  await expect(email).toHaveAttribute("aria-invalid", "true");
  await expect(email).toHaveAccessibleDescription(
    "A person with this email is already a member.",
  );
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByRole("status", { name: "Invite link" })).toHaveCount(
    0,
  );
});

test.describe("with password sign-in off", () => {
  test.use({ serviceWorkers: "block" });

  test("inviting a member or an admin notes that they sign in through single sign-on", async ({
    page,
  }) => {
    await signIn(page, admin);
    await page.route("**/api/v1/workspace", async (route) => {
      const response = await fetchFromItsOwnAddress(route, page.context());
      await route.fulfill({
        response,
        json: { ...(await response.json()), passwordSignIn: false },
      });
    });
    await openMembers(page);
    const dialog = await openInvite(page);
    const note = dialog.getByText(
      "Password sign-in is off, so they sign in through single sign-on.",
    );
    await expect(note).toBeVisible();
    const role = dialog.getByLabel("Invite as", { exact: true });
    await role.selectOption({ label: "Admin" });
    await expect(note).toBeVisible();
  });
});

test("with password sign-in on, the invite dialog adds no sign-in note", async ({
  page,
}) => {
  await signIn(page, admin);
  await openMembers(page);
  const dialog = await openInvite(page);
  await expect(dialog.getByText("Password sign-in is off")).toHaveCount(0);
});

test("at 390 pixels wide the Members page does not scroll sideways, shows each person's email and two-factor state under their name, and a row's actions open", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await api.request(createInviteRoute, {
    body: {
      email: `narrow-${suffix()}-with-a-rather-long-local-part@example.test`,
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, api);
  const table = await openMembers(page);
  const row = table.getByRole("row").filter({
    has: page.getByRole("button", {
      name: `Actions for ${reader.user.displayName}`,
    }),
  });
  const actions = row.getByRole("button");
  await expect(actions).toBeVisible();
  await expect(table.getByRole("columnheader")).toHaveText([
    "Name",
    "Role",
    "Status",
    "Actions",
  ]);
  await expect(row.getByText(reader.user.email, { exact: true })).toBeVisible();
  await expect(row.getByText("Two-factor off", { exact: true })).toBeVisible();
  await expectNoHorizontalScroll(page);
  expect(
    await table.evaluate(
      (element) =>
        element.parentElement !== null &&
        element.parentElement.scrollWidth <= element.parentElement.clientWidth,
    ),
  ).toBe(true);

  await actions.click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Change role…",
    "Suspend user…",
  ]);
  const box = await menu.boundingBox();
  expect(box !== null && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  await expectNoHorizontalScroll(page);
});
