import { randomBytes, randomUUID } from "node:crypto";
import {
  createProjectRoute,
  listProjectMembersRoute,
  type Project,
  updateUserRoute,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

function newTeam() {
  const suffix = randomBytes(4).toString("hex").toUpperCase();
  return { key: `J${suffix}`, name: `Garden ${suffix}` };
}

test("a workspace admin finds a private team under Teams, opens it under Exploring, and joins it after the notice", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const owner = await newReader(api, project);
  const team = await owner.api.request(createProjectRoute, { body: newTeam() });
  const admin = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: admin.user.id },
    body: { role: "admin" },
  });
  await signIn(page, admin.credentials);
  const sidebar = page.getByRole("navigation", { name: "Main" });
  await expect(sidebar.getByRole("link", { name: project.name })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: team.name })).toHaveCount(0);

  await sidebar.getByRole("link", { name: "Browse teams" }).click();
  await expect(page).toHaveURL("/teams");
  const joined = page.getByRole("region", { name: "Your teams" });
  await expect(joined.getByRole("link", { name: project.name })).toBeVisible();
  await expect(joined.getByText(team.name)).toHaveCount(0);
  const row = page
    .getByRole("region", { name: "Teams you can join" })
    .getByRole("listitem")
    .filter({ hasText: team.name });
  await expect(row.getByRole("img", { name: "Private" })).toBeVisible();
  await expect(
    row.getByRole("button", { name: `Join ${team.name}` }),
  ).toBeVisible();

  await row.getByRole("link", { name: team.name }).click();
  await expect(page).toHaveURL(`/teams/${team.key}`);
  await expect(
    sidebar.getByRole("heading", { name: "Exploring" }),
  ).toBeVisible();
  await expect(
    sidebar.getByRole("link", { name: team.name }),
  ).toHaveAccessibleDescription("Private team");
  const main = page.getByRole("main");
  await expect(main.getByRole("link", { name: "Settings" })).toBeVisible();
  await main.getByRole("button", { name: `Join ${team.name}` }).click();
  const dialog = page.getByRole("dialog", { name: `Join ${team.name}?` });
  await expect(
    dialog.getByText("Members will see that you joined."),
  ).toBeVisible();
  const join = answered(page, "POST", /\/teams\/[^/]+\/join$/);
  await dialog.getByRole("button", { name: "Join" }).click();
  expect((await join).status()).toBe(204);
  await expect(dialog).toHaveCount(0);
  await expect(main.getByRole("button", { name: /^Join / })).toHaveCount(0);
  await expect(sidebar.getByRole("heading", { name: "Exploring" })).toHaveCount(
    0,
  );
  await expect(sidebar.getByRole("link", { name: team.name })).toBeVisible();
  const members = await owner.api.requestAll(listProjectMembersRoute, {
    params: { key: team.key },
  });
  expect(members.map(({ actor, role }) => [actor.id, role])).toContainEqual([
    admin.user.id,
    "member",
  ]);
});

test("a person who has not joined a public team sees Join and no Settings, and the team under Exploring until they leave its page", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, { body: newTeam() });
  const visitor = await newReader(api, team);
  const hidden = { ...newTeam(), id: randomUUID(), visibility: "private" };
  const open = { ...team, visibility: "public", myRole: null };
  const listsTeams = (url: URL) => url.pathname === "/api/v1/projects";
  await page.route(listsTeams, async (route) => {
    const response = await fetchFromItsOwnAddress(route, page.context());
    const body: { data: Project[] } = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        data: body.data.map((item) => (item.id === team.id ? open : item)),
      },
    });
  });
  await page.route(
    (url) => url.pathname === "/api/v1/joinable-teams",
    (route) =>
      route.fulfill({
        json: {
          data: [
            {
              id: team.id,
              key: team.key,
              name: team.name,
              visibility: "public",
            },
            hidden,
          ],
          nextCursor: null,
        },
      }),
  );
  await signIn(page, visitor.credentials);
  await page.goto(`/teams/${team.key}`);
  const sidebar = page.getByRole("navigation", { name: "Main" });
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: team.name })).toBeVisible();
  await expect(sidebar.getByText("No teams yet")).toBeVisible();
  await expect(
    sidebar.getByRole("heading", { name: "Exploring" }),
  ).toBeVisible();
  await expect(
    sidebar.getByRole("link", { name: team.name }),
  ).toHaveAccessibleDescription("");
  await expect(
    main.getByRole("button", { name: `Join ${team.name}` }),
  ).toBeVisible();
  await expect(main.getByRole("link", { name: "Projects" })).toBeVisible();
  await expect(main.getByRole("link", { name: "Settings" })).toHaveCount(0);

  await sidebar.getByRole("link", { name: "Browse teams" }).click();
  await expect(
    page
      .getByRole("region", { name: "Your teams" })
      .getByText("You have not joined a team."),
  ).toBeVisible();
  await expect(sidebar.getByRole("heading", { name: "Exploring" })).toHaveCount(
    0,
  );
  await expect(sidebar.getByRole("link", { name: team.name })).toHaveCount(0);
  const rows = page
    .getByRole("region", { name: "Teams you can join" })
    .getByRole("listitem");
  const openRow = rows.filter({ hasText: team.name });
  await expect(openRow.getByRole("img", { name: "Private" })).toHaveCount(0);
  const hiddenRow = rows.filter({ hasText: hidden.name });
  await expect(hiddenRow.getByRole("img", { name: "Private" })).toBeVisible();
  await expect(hiddenRow.getByRole("link")).toHaveCount(0);
  await expect(
    hiddenRow.getByRole("button", { name: `Join ${hidden.name}` }),
  ).toBeVisible();

  await openRow.getByRole("link", { name: team.name }).click();
  await page.unroute(listsTeams);
  const join = answered(page, "POST", /\/teams\/[^/]+\/join$/);
  await main.getByRole("button", { name: `Join ${team.name}` }).click();
  expect((await join).status()).toBe(204);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(main.getByRole("button", { name: /^Join / })).toHaveCount(0);
  await expect(sidebar.getByRole("heading", { name: "Exploring" })).toHaveCount(
    0,
  );
  await expect(
    sidebar.getByRole("link", { name: team.name }),
  ).toHaveAccessibleDescription("Private team");
});
