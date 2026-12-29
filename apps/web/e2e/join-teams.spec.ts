import { randomUUID } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  createTeamRoute,
  type JoinableTeam,
  listProjectMembersRoute,
  removeProjectMemberRoute,
  updateTeamRoute,
  updateUserRoute,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

test("Teams and the team page show public descriptions while the command menu leaves private teams out", async ({
  page,
}, testInfo) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const suffix = uniqueSuffix(8).toUpperCase();
  const description =
    "We look after community gardens, share tools and seeds, and help neighbors grow food across the city.";
  const privateText = "Coordinate the orchard inventory";
  const publicTeam = await api.request(createTeamRoute, {
    body: {
      key: `G${suffix}`,
      name: "Community gardens",
      description,
      visibility: "public",
    },
  });
  const privateTeam = await api.request(createTeamRoute, {
    body: {
      key: `P${suffix}`,
      name: "Orchard inventory",
      description: privateText,
      visibility: "private",
    },
  });
  await openSignedIn(page, reader.api, "/teams");
  const joinable = page.getByRole("region", { name: "Teams you can join" });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/teams");
    await expect(joinable.getByText(description)).toBeVisible();
    await expect(page.getByText(privateText)).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`teams-${width}.png`) });
    await joinable.getByRole("link", { name: publicTeam.name }).click();
    const main = page.getByRole("main");
    await expect(
      main.getByRole("heading", { name: publicTeam.name }),
    ).toBeVisible();
    const purpose = main
      .getByRole("paragraph")
      .filter({ hasText: description });
    await expect(purpose).toBeVisible();
    const lineCount = () =>
      purpose.evaluate((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        return text.getClientRects().length;
      });
    if (width === 390) await expect.poll(lineCount).toBeGreaterThan(1);
    else await expect.poll(lineCount).toBe(1);
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`team-${width}.png`) });
  }
  await page.keyboard.press("Control+k");
  const command = page.getByRole("combobox", { name: "Command menu" });
  await command.fill(publicTeam.name);
  await expect(
    page.getByRole("option", { name: `Go to ${publicTeam.name}` }),
  ).toBeVisible();
  await command.fill(privateTeam.name);
  await expect(page.getByText("No results")).toBeVisible();
  await expect(page.getByText(privateText)).toHaveCount(0);
});

function newTeam() {
  const suffix = uniqueSuffix(8).toUpperCase();
  return { key: `J${suffix}`, name: `Garden ${suffix}` };
}

test("a workspace owner finds a private team under Teams, joins it after the notice, and can join it again after leaving it in Settings", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const owner = await newReader(api, project);
  const team = await owner.api.request(createProjectRoute, { body: newTeam() });
  const admin = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: admin.user.id },
    body: { workspaceRole: "owner" },
  });
  await openSignedIn(page, admin.api);
  const sidebar = page.getByRole("navigation", { name: "Main" });
  await expect(
    sidebar.getByRole("link", { name: project.name, exact: true }),
  ).toBeVisible();
  await expect(
    sidebar.getByRole("link", { name: team.name, exact: true }),
  ).toHaveCount(0);

  await sidebar.getByRole("link", { name: "Browse teams" }).click();
  await expect(page).toHaveURL("/teams");
  const joined = page.getByRole("region", { name: "Your teams" });
  await expect(
    joined.getByRole("link", { name: project.name, exact: true }),
  ).toBeVisible();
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
    sidebar.getByRole("link", { name: team.name, exact: true }),
  ).toHaveAccessibleDescription("Private team");
  const main = page.getByRole("main");
  await expect(
    main.getByRole("link", { name: "Team settings", exact: true }),
  ).toBeVisible();
  const opens = main.getByRole("button", { name: `Join ${team.name}` });
  const dialog = page.getByRole("dialog", { name: `Join ${team.name}?` });
  await opens.click();
  await expect(
    dialog.getByText("Members will see that you joined."),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opens).toBeFocused();
  await opens.click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(opens).toBeFocused();

  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === `/api/v1/teams/${team.key}/join`,
    async (route) => {
      reached.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  await opens.click();
  const join = answered(page, "POST", /\/teams\/[^/]+\/join$/);
  await dialog.getByRole("button", { name: "Join" }).click();
  await reached.promise;
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  release.resolve();
  expect((await join).status()).toBe(204);
  await expect(dialog).toHaveCount(0);
  await expect(main.getByRole("heading", { name: team.name })).toBeFocused();
  await expect(main.getByRole("button", { name: /^Join / })).toHaveCount(0);
  await expect(sidebar.getByRole("heading", { name: "Exploring" })).toHaveCount(
    0,
  );
  await expect(
    sidebar.getByRole("link", { name: team.name, exact: true }),
  ).toBeVisible();
  const members = await owner.api.requestAll(listProjectMembersRoute, {
    params: { key: team.key },
  });
  expect(members.map(({ actor, role }) => [actor.id, role])).toContainEqual([
    admin.user.id,
    "member",
  ]);

  await sidebar.getByRole("link", { name: "Browse teams" }).click();
  await expect(row).toHaveCount(0);
  await joined.getByRole("link", { name: team.name, exact: true }).click();
  await main.getByRole("link", { name: "Team settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings" })
    .getByRole("list", { name: team.name, exact: true })
    .getByRole("link", { name: "Members", exact: true })
    .click();
  const role = main.getByRole("combobox", {
    name: `Role of ${admin.user.displayName}`,
  });
  await expect(role).toHaveValue("member");
  await main
    .getByRole("button", { name: `Remove ${admin.user.displayName}` })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Remove" })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(role).toHaveCount(0);
  await main.getByRole("link", { name: `${team.key} · ${team.name}` }).click();
  await expect(
    sidebar.getByRole("heading", { name: "Exploring" }),
  ).toBeVisible();
  await sidebar.getByRole("link", { name: "Browse teams" }).click();
  await expect(
    row.getByRole("button", { name: `Join ${team.name}` }),
  ).toBeVisible();
});

test("a person who has not joined a public team sees Join and no Settings, and the team under Exploring until they leave its page", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const visitor = await newReader(api, project);
  await api.request(removeProjectMemberRoute, {
    params: { key: project.key, actorId: visitor.user.id },
  });
  const team = await api.request(createTeamRoute, {
    body: { ...newTeam(), visibility: "public" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Water the beds" },
  });
  const hidden = { ...newTeam(), id: randomUUID(), visibility: "private" };
  await page.route(
    (url) => url.pathname === "/api/v1/joinable-teams",
    async (route) => {
      const response = await fetchFromItsOwnAddress(route, page.context());
      const body: { data: JoinableTeam[] } = await response.json();
      const data = body.data.filter(({ id }) => id === team.id);
      await route.fulfill({
        response,
        json: { data: [...data, hidden], nextCursor: null },
      });
    },
  );
  await openSignedIn(page, visitor.api, `/teams/${team.key}`);
  const sidebar = page.getByRole("navigation", { name: "Main" });
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: team.name })).toBeVisible();
  await expect(main.getByText(task.title)).toBeVisible();
  await expect(sidebar.getByText("No teams yet")).toBeVisible();
  await expect(
    sidebar.getByRole("heading", { name: "Exploring" }),
  ).toBeVisible();
  await expect(
    sidebar.getByRole("link", { name: team.name, exact: true }),
  ).toHaveAccessibleDescription("");
  await expect(
    main.getByRole("button", { name: `Join ${team.name}` }),
  ).toBeVisible();
  await expect(main.getByRole("link", { name: "Projects" })).toBeVisible();
  await expect(
    main.getByRole("link", { name: "Team settings", exact: true }),
  ).toHaveCount(0);

  await sidebar.getByRole("link", { name: "Browse teams" }).click();
  await expect(
    page
      .getByRole("region", { name: "Your teams" })
      .getByText("You have not joined a team."),
  ).toBeVisible();
  await expect(sidebar.getByRole("heading", { name: "Exploring" })).toHaveCount(
    0,
  );
  await expect(
    sidebar.getByRole("link", { name: team.name, exact: true }),
  ).toHaveCount(0);
  const rows = page
    .getByRole("region", { name: "Teams you can join" })
    .getByRole("listitem");
  const openRow = rows.filter({ hasText: team.name });
  await expect(openRow.getByRole("img", { name: "Private" })).toHaveCount(0);
  const hiddenRow = rows.filter({ hasText: hidden.name });
  await expect(hiddenRow.getByRole("img", { name: "Private" })).toBeVisible();
  await expect(hiddenRow.getByRole("link")).toHaveCount(0);
  await page.route(
    (url) => url.pathname === `/api/v1/teams/${hidden.key}/join`,
    (route) => route.fulfill({ status: 204 }),
  );
  const joinHidden = hiddenRow.getByRole("button", {
    name: `Join ${hidden.name}`,
  });
  await joinHidden.click();
  await page.getByRole("dialog").getByRole("button", { name: "Join" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(joinHidden).toBeFocused();

  await openRow.getByRole("link", { name: team.name }).click();
  const join = answered(page, "POST", /\/teams\/[^/]+\/join$/);
  await main.getByRole("button", { name: `Join ${team.name}` }).click();
  expect((await join).status()).toBe(204);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(main.getByRole("button", { name: /^Join / })).toHaveCount(0);
  await expect(sidebar.getByRole("heading", { name: "Exploring" })).toHaveCount(
    0,
  );
  await expect(
    sidebar.getByRole("link", { name: team.name, exact: true }),
  ).toHaveAccessibleDescription("");

  await api.request(updateTeamRoute, {
    params: { key: team.key },
    body: { visibility: "private" },
  });
  await page.reload();
  await expect(
    sidebar.getByRole("link", { name: team.name, exact: true }),
  ).toHaveAccessibleDescription("Private team");
});
