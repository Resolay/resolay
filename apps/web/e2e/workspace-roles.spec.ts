import {
  createProjectRoute,
  getProjectRoute,
  listAuditEntriesRoute,
  setProjectMemberRoute,
  updateUserRoute,
  type WorkspaceRoleWithOwner,
} from "@resolay/schema";
import { type Client, ProblemError } from "@resolay/sdk";
import { test } from "./empty-workspace.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page } from "./test.ts";

function suffix() {
  return uniqueSuffix(8).toUpperCase();
}

async function personWithRole(
  api: Client,
  workspaceRole: WorkspaceRoleWithOwner,
  base?: URL,
): Promise<Reader> {
  const { project } = await workspace(base);
  const person = await newReader(api, project, undefined, base);
  await api.request(updateUserRoute, {
    params: { id: person.user.id },
    body: { workspaceRole },
  });
  return person;
}

async function privateTeamOf(lead: Reader) {
  return lead.api.request(createProjectRoute, {
    body: { key: `R${suffix()}`, name: `Roles ${suffix()}` },
  });
}

async function openMembers(page: Page) {
  await page.goto("/settings/admin/members");
  return page.getByRole("table", { name: "Members" });
}

function rowOf(table: Locator, { user }: Reader) {
  return table.getByRole("row").filter({ hasText: user.email });
}

async function changeRoleOf(page: Page, table: Locator, person: Reader) {
  await rowOf(table, person)
    .getByRole("button", { name: `Actions for ${person.user.displayName}` })
    .click();
  await page.getByRole("menuitem", { name: "Change role…" }).click();
  return page.getByRole("dialog", { name: "Change role" });
}

async function refusal(request: Promise<unknown>) {
  const error = await request.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  return error instanceof ProblemError ? error.slug : error;
}

test("an admin who is not an owner manages members and agents, sees no owner-only settings, changes no owner, makes nobody an owner, and opens a private team only after joining it", async ({
  page,
}) => {
  const { api } = await workspace();
  const noa = await personWithRole(api, "admin");
  const olga = await personWithRole(api, "owner");
  const mia = await personWithRole(api, "member");
  const team = await privateTeamOf(mia);

  await openSignedIn(page, noa.api, "/settings/admin/workspace");
  const nav = page.getByRole("navigation", { name: "Settings" });
  for (const shown of ["Workspace", "Members", "Agents", "Webhooks"]) {
    await expect(nav.getByRole("link", { name: shown })).toBeVisible();
  }
  for (const hidden of ["Security", "OAuth clients", "Audit log"]) {
    await expect(
      nav.getByRole("link", { name: hidden, exact: true }),
    ).toHaveCount(0);
  }
  await expect(
    page.getByRole("region", { name: "Agent guidance" }),
  ).toBeVisible();
  for (const ownersOnly of ["Team creation", "Audit log retention"]) {
    await expect(page.getByRole("region", { name: ownersOnly })).toHaveCount(0);
  }
  await expect(page.getByRole("form", { name: "Name" })).toHaveCount(0);
  for (const path of ["security", "oauth-clients", "audit-log"]) {
    await page.goto(`/settings/admin/${path}`);
    await expect(
      page.getByRole("heading", { name: "Not found" }),
    ).toBeVisible();
  }

  const table = await openMembers(page);
  await expect(rowOf(table, olga).getByRole("cell").nth(1)).toHaveText("Owner");
  await expect(rowOf(table, olga).getByRole("button")).toHaveCount(0);
  const dialog = await changeRoleOf(page, table, mia);
  const role = dialog.getByLabel("Role", { exact: true });
  await expect(role.getByRole("option")).toHaveText(["Member", "Admin"]);
  await role.selectOption({ label: "Admin" });
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(rowOf(table, mia).getByRole("cell").nth(1)).toHaveText("Admin");

  expect(await refusal(noa.api.request(listAuditEntriesRoute, {}))).toBe(
    "workspace-owner-required",
  );
  expect(
    await refusal(
      noa.api.request(updateUserRoute, {
        params: { id: mia.user.id },
        body: { workspaceRole: "owner" },
      }),
    ),
  ).toBe("workspace-owner-required");
  const params = { key: team.key };
  expect(await refusal(noa.api.request(getProjectRoute, { params }))).toBe(
    "not-found",
  );
  expect(await refusal(olga.api.request(getProjectRoute, { params }))).toBe(
    "not-found",
  );
  await page.goto("/teams");
  await page.getByRole("button", { name: `Join ${team.name}` }).click();
  await page
    .getByRole("dialog", { name: `Join ${team.name}?` })
    .getByRole("button", { name: "Join", exact: true })
    .click();
  await expect(
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: team.name, exact: true }),
  ).toBeVisible();
  expect((await noa.api.request(getProjectRoute, { params })).myRole).toBe(
    "member",
  );
});

test("an owner changes workspace roles without changing private team membership", async ({
  emptyWorkspace: { page, url },
}) => {
  const { api } = await workspace(url);
  const olga = await personWithRole(api, "owner", url);
  const mia = await personWithRole(api, "member", url);
  const team = await privateTeamOf(mia);
  await openSignedIn(page, api);
  const table = await openMembers(page);
  const promotion = await changeRoleOf(page, table, mia);
  const role = promotion.getByLabel("Role", { exact: true });
  await expect(role.getByRole("option")).toHaveText([
    "Member",
    "Admin",
    "Owner",
  ]);
  await role.selectOption({ label: "Owner" });
  await promotion.getByRole("button", { name: "Save" }).click();
  await expect(rowOf(table, mia).getByRole("cell").nth(1)).toHaveText("Owner");

  const demotion = await changeRoleOf(page, table, olga);
  const save = demotion.getByRole("button", { name: "Save" });
  await demotion
    .getByLabel("Role", { exact: true })
    .selectOption({ label: "Admin" });
  await expect(demotion).toContainText(
    "Their team memberships will stay the same.",
  );
  await save.click();
  await expect(rowOf(table, olga).getByRole("cell").nth(1)).toHaveText("Admin");
  expect(
    await refusal(
      olga.api.request(getProjectRoute, { params: { key: team.key } }),
    ),
  ).toBe("not-found");
});

test("the member list of a private team names the workspace owners and admins in it, also at 390 pixels wide", async ({
  page,
}) => {
  const { api } = await workspace();
  const lead = await personWithRole(api, "member");
  const olga = await personWithRole(api, "owner");
  const noa = await personWithRole(api, "admin");
  const team = await privateTeamOf(lead);
  for (const { user } of [olga, noa]) {
    await lead.api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: user.id },
      body: { role: "member" },
    });
  }

  await installApiSession(page, lead.api);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/teams/${team.key}/settings/members`);
    const members = page.getByRole("region", { name: "Members" });
    const rowFor = ({ user }: Reader) =>
      members.getByRole("listitem").filter({ hasText: `@${user.handle}` });
    for (const [person, tag] of [
      [olga, "Workspace owner"],
      [noa, "Workspace admin"],
    ] as const) {
      await expect(
        rowFor(person).getByText(tag, { exact: true }),
      ).toBeInViewport({ ratio: 1 });
    }
    await expect(rowFor(lead)).not.toContainText("Workspace");
    await expect(members).not.toContainText(
      "Workspace owners can view this team.",
    );
    await expectNoHorizontalScroll(page);
  }
});
