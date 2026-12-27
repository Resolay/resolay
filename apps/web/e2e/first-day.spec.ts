import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createTaskRoute,
  createTeamRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  type TeamKey,
  updateTeamRoute,
  updateUserRoute,
} from "@resolay/schema";
import { admin } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { propertyChip } from "./property-chips.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ colorScheme: "light", serviceWorkers: "block" });

const publicTeams: TeamKey[] = [];

test.afterEach(async () => {
  if (publicTeams.length === 0) return;
  const { api } = await workspace();
  for (const key of publicTeams.splice(0)) {
    await api.request(updateTeamRoute, {
      params: { key },
      body: { visibility: "private" },
    });
  }
});

const suffix = () => randomBytes(4).toString("hex");
const teamInput = (prefix: string) => {
  const code = suffix();
  return { key: `${prefix}${code.toUpperCase()}`, name: `Garden ${code}` };
};

test("a person without a team can browse teams from empty My tasks", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await api.request(removeProjectMemberRoute, {
    params: { key: project.key, actorId: reader.user.id },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  const main = page.getByRole("main");
  await expect(main.getByText("You belong to no teams yet")).toBeVisible();
  await main.getByRole("link", { name: "Browse teams" }).click();
  await expect(page).toHaveURL("/teams");
});

for (const publicTeam of [false, true]) {
  test(`New task from Assigned assigns it to me and defaults to the ${publicTeam ? "public" : "private"} team`, async ({
    page,
  }) => {
    const { api, project } = await workspace();
    const reader = await newReader(api, project);
    const expected = publicTeam
      ? await reader.api.request(createTeamRoute, {
          body: { ...teamInput("P"), visibility: "public" },
        })
      : project;
    if (publicTeam) publicTeams.push(expected.key);
    await signIn(page, reader.credentials);
    await page.getByRole("button", { name: "Create new task" }).click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    await expect(dialog.getByRole("combobox", { name: "Team" })).toHaveValue(
      expected.id,
    );
    await expect(propertyChip(dialog, "Assignee")).toHaveText(
      reader.user.displayName,
    );
    const title = `Plan the planting ${suffix()}`;
    await dialog.getByRole("textbox", { name: "Title" }).fill(title);
    await dialog.getByRole("button", { name: "Create task" }).click();
    await expect(page.getByRole("main").getByText(title)).toBeVisible();
  });
}

test("Browse teams shows leaders and people only for readable teams and offers Open after joining", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: reader.user.id },
    body: { workspaceRole: "admin" },
  });
  const publicTeam = await api.request(createTeamRoute, {
    body: { ...teamInput("B"), visibility: "public" },
  });
  publicTeams.push(publicTeam.key);
  const hiddenTeam = await api.request(createTeamRoute, {
    body: { ...teamInput("H"), visibility: "private" },
  });
  await signIn(page, reader.credentials);
  const membersRequested: string[] = [];
  page.on("request", (request) =>
    membersRequested.push(new URL(request.url()).pathname),
  );
  await page.goto("/teams");
  const available = page.getByRole("region", { name: "Teams you can join" });
  const publicRow = available
    .getByRole("listitem")
    .filter({ hasText: publicTeam.name });
  const hiddenRow = available
    .getByRole("listitem")
    .filter({ hasText: hiddenTeam.name });
  await expect(
    available.getByText("Ask a team owner to add you to their private team."),
  ).toBeVisible();
  await expect(
    publicRow.getByText(`1 person · Led by ${admin.displayName}`),
  ).toBeVisible();
  await expect(
    hiddenRow.getByRole("button", { name: `Join ${hiddenTeam.name}` }),
  ).toBeVisible();
  await expect(hiddenRow.getByText(/\d+ (person|people)|Led by/)).toHaveCount(
    0,
  );
  await publicRow
    .getByRole("button", { name: `Join ${publicTeam.name}` })
    .click();
  const joined = page.getByRole("region", { name: "Your teams" });
  const row = joined.getByRole("listitem").filter({ hasText: publicTeam.name });
  await expect(
    row.getByText(`2 people · Led by ${admin.displayName}`),
  ).toBeVisible();
  await row.getByRole("link", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(`/teams/${publicTeam.key}`);
  expect(membersRequested).not.toContain(
    `/api/v1/projects/${hiddenTeam.key}/members`,
  );
});

test("Assignee puts people before a separate group of agents and keeps every choice", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const owner = await newReader(api, project, "Zinnia");
  const team = await owner.api.request(createTeamRoute, {
    body: { ...teamInput("A"), visibility: "private" },
  });
  const person = await newReader(api, team, "Willow");
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Aster", handle: `aster-${suffix()}` },
  });
  await owner.api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  const { task } = await owner.api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Sort the seedlings" },
  });
  await signIn(page, owner.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Assignee: Unassigned" }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByText("Agents", { exact: true })).toBeVisible();
  await expect(
    menu.getByText("Assignee owns the task. Delegate to… hands it off."),
  ).toHaveCount(0);
  await expect(menu.getByRole("menuitem")).toHaveText([
    /Unassigned/,
    owner.user.displayName,
    person.user.displayName,
    agent.displayName,
  ]);
});

test("Delegate explains how to add an agent and links team managers to Members", async ({
  page,
  browser,
}) => {
  const { api, project } = await workspace();
  const member = await newReader(api, project);
  const team = await api.request(createTeamRoute, {
    body: { ...teamInput("D"), visibility: "public" },
  });
  publicTeams.push(team.key);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Prepare beds",
      assigneeId: member.user.id,
    },
  });
  const membersPath = `/teams/${team.key}/settings#members`;
  const hint = "Add an agent under Members in team settings.";
  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Delegate to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await expect(dialog.getByRole("link", { name: hint })).toHaveAttribute(
    "href",
    membersPath,
  );

  const visitor = await browser.newPage({
    baseURL: new URL(page.url()).origin,
  });
  try {
    await signIn(visitor, member.credentials);
    await visitor.goto(`/tasks/${task.identifier}`);
    await visitor.getByRole("button", { name: "Delegate to…" }).click();
    const prompt = visitor.getByRole("dialog", { name: "Delegate to…" });
    await expect(prompt.getByText(hint)).toBeVisible();
    await expect(prompt.getByRole("link", { name: hint })).toHaveCount(0);
  } finally {
    await visitor.close();
  }
});

test("agent settings names its teams and opens Members for a team manager", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const manager = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: manager.user.id },
    body: { workspaceRole: "admin" },
  });
  const team = await manager.api.request(createTeamRoute, {
    body: { ...teamInput("S"), visibility: "private" },
  });
  const another = await manager.api.request(createTeamRoute, {
    body: { ...teamInput("T"), visibility: "private" },
  });
  const unavailable = await manager.api.request(createTeamRoute, {
    body: { ...teamInput("U"), visibility: "private" },
  });
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Planter", handle: `planter-${suffix()}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  await signIn(page, manager.credentials);
  const memberPath = `/api/v1/projects/${unavailable.key}/members`;
  await page.route(
    (url) => url.pathname === memberPath,
    (route) =>
      route.fulfill({
        status: 404,
        json: { slug: "not-found", title: "Not found", status: 404 },
      }),
  );
  const browseRead = page.waitForResponse(
    (response) => new URL(response.url()).pathname === memberPath,
  );
  await page.goto("/teams");
  expect((await browseRead).status()).toBe(404);
  const row = page
    .getByRole("region", { name: "Your teams" })
    .getByRole("listitem")
    .filter({ hasText: unavailable.name });
  await expect(
    row.getByRole("link", { name: unavailable.name, exact: true }),
  ).toBeVisible();
  await expect(row.getByText(/\d+ (person|people)|Led by/)).toHaveCount(0);
  const settingsRead = page.waitForResponse(
    (response) => new URL(response.url()).pathname === memberPath,
  );
  await page.goto(`/settings/admin/agents/${agent.id}`);
  expect((await settingsRead).status()).toBe(404);
  const teams = page.getByRole("region", { name: "Teams" });
  const joined = teams.getByRole("link", { name: project.name, exact: true });
  await expect(joined).toHaveAttribute("href", `/teams/${project.key}`);
  const choices = teams.getByText("Add to:", { exact: false });
  await expect(
    choices.getByRole("link", { name: another.name }),
  ).toHaveAttribute("href", `/teams/${another.key}/settings#members`);
  await expect(teams.getByRole("link", { name: unavailable.name })).toHaveCount(
    0,
  );
  await choices.getByRole("link", { name: team.name }).click();
  await expect(page).toHaveURL(`/teams/${team.key}/settings#members`);
  const members = page.getByRole("region", { name: "Members", exact: true });
  await expect(
    members.getByRole("option", { name: new RegExp(agent.handle) }),
  ).toHaveCount(1);
});
