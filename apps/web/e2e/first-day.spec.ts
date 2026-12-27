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

for (const choice of ["public", "private", "revoked"] as const) {
  test(`New task from Assigned shows me before reading members and handles ${choice} membership`, async ({
    page,
  }) => {
    const { api, project } = await workspace();
    const reader = await newReader(api, project);
    const expected =
      choice === "public"
        ? await reader.api.request(createTeamRoute, {
            body: { ...teamInput("P"), visibility: "public" },
          })
        : project;
    if (choice === "public") publicTeams.push(expected.key);
    if (choice === "revoked") {
      await api.request(updateUserRoute, {
        params: { id: reader.user.id },
        body: { workspaceRole: "owner" },
      });
    }
    await signIn(page, reader.credentials);
    const roster = Promise.withResolvers<void>();
    await page.route(
      (url) => url.pathname === `/api/v1/projects/${expected.key}/members`,
      async (route) => {
        await roster.promise;
        await route.fallback();
      },
    );
    const writes: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/v1/tasks"
      )
        writes.push(request.url());
    });
    try {
      await page.getByRole("button", { name: "Create new task" }).click();
      const dialog = page.getByRole("dialog", { name: "New task" });
      await expect(dialog.getByRole("combobox", { name: "Team" })).toHaveValue(
        expected.id,
      );
      const title = `Plan the planting ${suffix()}`;
      const field = dialog.getByRole("textbox", { name: "Title" });
      await field.fill(title);
      await expect(propertyChip(dialog, "Assignee")).toHaveText(
        reader.user.displayName,
      );
      await field.press("Enter");
      await expect(
        dialog
          .getByRole("status")
          .filter({ hasText: "Your task will be created" }),
      ).toBeVisible();
      expect(writes).toHaveLength(0);
      if (choice === "revoked") {
        await api.request(removeProjectMemberRoute, {
          params: { key: project.key, actorId: reader.user.id },
        });
        roster.resolve();
        await expect(
          propertyChip(dialog, "Assignee"),
        ).toHaveAccessibleDescription(
          "Choose another assignee or select Unassigned.",
        );
        await field.press("Enter");
        await expect(propertyChip(dialog, "Assignee")).toBeFocused();
        expect(writes).toHaveLength(0);
      } else {
        roster.resolve();
        await expect(page.getByRole("main").getByText(title)).toBeVisible();
        expect(writes).toHaveLength(1);
      }
    } finally {
      roster.resolve();
    }
  });
}

test("Browse teams opens a joined team without reading any team members", async ({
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
  const open = row.getByRole("link", {
    name: `Open ${publicTeam.name}`,
    exact: true,
  });
  await expect(open).toBeVisible();
  await expect(
    row.getByRole("link", { name: publicTeam.name, exact: true }),
  ).toBeFocused();
  expect(membersRequested.filter((path) => /\/members$/.test(path))).toEqual(
    [],
  );
  await open.click();
  await expect(page).toHaveURL(`/teams/${publicTeam.key}`);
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
  await api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Plant the border" },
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

  const note = dialog.getByRole("textbox", { name: "Hand-off note" });
  await note.fill("Plant the taller seedlings first.");
  await dialog.getByRole("link", { name: hint }).click();
  const heading = page.getByRole("heading", { name: "Members", exact: true });
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Delegate to…" }).click();
  await expect(note).toHaveText("Plant the taller seedlings first.");

  await page.goto(`/teams/${team.key}?view=list`);
  const links = page.locator("main a[data-row]");
  await expect(links).toHaveCount(2);
  await links.first().focus();
  await page.keyboard.press("Control+a");
  await page.getByRole("button", { name: "Delegate to…" }).click();
  await expect(dialog.getByText(hint)).toBeVisible();
  await expect(dialog.getByRole("link", { name: hint })).toHaveCount(0);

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
  const firstRead = Promise.withResolvers<void>();
  let reject = true;
  await page.route(
    (url) => url.pathname === memberPath,
    async (route) => {
      await firstRead.promise;
      if (reject) {
        reject = false;
        await route.fulfill({
          status: 404,
          json: { slug: "not-found", title: "Not found", status: 404 },
        });
      } else await route.fallback();
    },
  );
  await page.goto(`/settings/admin/agents/${agent.id}`);
  const teams = page.getByRole("region", { name: "Teams" });
  const empty = teams.getByText("This agent belongs to no teams you can see.");
  try {
    await expect(teams.getByRole("status")).toHaveText("Loading…");
    await expect(empty).toHaveCount(0);
  } finally {
    firstRead.resolve();
  }
  await expect(teams.getByText("Could not load every team.")).toBeVisible();
  await expect(empty).toHaveCount(0);
  const joined = teams.getByRole("link", { name: project.name, exact: true });
  await expect(joined).toHaveAttribute("href", `/teams/${project.key}`);
  const choices = teams.getByText("Add to:", { exact: false });
  await expect(
    choices.getByRole("link", { name: another.name }),
  ).toHaveAttribute("href", `/teams/${another.key}/settings#members`);
  await expect(teams.getByRole("link", { name: unavailable.name })).toHaveCount(
    0,
  );
  await teams.getByRole("button", { name: "Try again" }).click();
  await expect(
    choices.getByRole("link", { name: unavailable.name }),
  ).toBeVisible();
  await expect(teams.getByText("Could not load every team.")).toHaveCount(0);
  await choices.getByRole("link", { name: team.name }).click();
  await expect(page).toHaveURL(`/teams/${team.key}/settings#members`);
  const members = page.getByRole("heading", { name: "Members", exact: true });
  await expect(members).toBeFocused();
  await expect(members).toBeInViewport();
});
