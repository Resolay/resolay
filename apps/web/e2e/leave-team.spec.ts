import type { Page } from "@playwright/test";
import {
  createLabelRoute,
  createTaskRoute,
  createTeamRoute,
  listLabelsRoute,
  listProjectMembersRoute,
  listStatusesRoute,
  problemMediaType,
  problemType,
  setProjectMemberRoute,
  type TeamVisibility,
  updateTeamRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function joinedTeam(visibility: TeamVisibility) {
  const { api, project } = await workspace();
  const suffix = uniqueSuffix(8).toUpperCase();
  const owner = await newReader(api, project);
  const team = await owner.api.request(createTeamRoute, {
    body: { key: `L${suffix}`, name: `Meadow ${suffix}`, visibility },
  });
  const member = await newReader(api, project);
  await owner.api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: member.user.id },
    body: { role: "member" },
  });
  return { owner, member, team };
}

async function hide(
  owner: Awaited<ReturnType<typeof joinedTeam>>["owner"],
  key: string,
) {
  await owner.api.request(updateTeamRoute, {
    params: { key },
    body: { visibility: "private" },
  });
}

function leaveDialog(page: Page, name: string) {
  return page.getByRole("dialog", { name: `Leave ${name}?` });
}

async function openLeave(page: Page, name: string, area = "page") {
  const actions = page
    .getByRole("main")
    .getByRole("button", { name: `${name} ${area} actions`, exact: true });
  await actions.click();
  await page.getByRole("menuitem", { name: "Leave team…" }).click();
  return { actions, dialog: leaveDialog(page, name) };
}

const assigned = "tasks assigned to you stay assigned";

test("leaving a public team from its page keeps the page, offers Join and focuses the team's name, and Join by key keeps it there", async ({
  page,
}) => {
  const { owner, member, team } = await joinedTeam("public");
  await openSignedIn(page, member.api, `/teams/${team.key}`);
  const main = page.getByRole("main");
  const sidebar = page.getByRole("navigation", { name: "Main" });
  const { actions, dialog } = await openLeave(page, team.name);
  await expect(dialog).toContainText("and join again");
  await expect(dialog).toContainText(assigned);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(actions).toBeFocused();

  await openLeave(page, team.name);
  await dialog.getByRole("button", { name: "Leave team" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(`/teams/${team.key}`);
  const heading = main.getByRole("heading", { name: team.name });
  await expect(heading).toBeFocused();
  await expect(actions).toHaveCount(0);
  await expect(
    sidebar.getByRole("heading", { name: "Exploring" }),
  ).toBeVisible();
  const members = await owner.api.requestAll(listProjectMembersRoute, {
    params: { key: team.key },
  });
  expect(members.map(({ actor }) => actor.id)).not.toContain(member.user.id);

  const join = main.getByRole("button", { name: `Join ${team.name}` });
  await join.focus();
  await page.keyboard.press("Enter");
  await expect(join).toHaveCount(0);
  await expect(heading).toBeFocused();
  await hide(owner, team.key);
});

test("leaving and joining a public team under Teams focuses the team's name in the list it moved to", async ({
  page,
}) => {
  const { owner, member, team } = await joinedTeam("public");
  await openSignedIn(page, member.api, "/teams");
  const yours = page.getByRole("region", { name: "Your teams" });
  const others = page.getByRole("region", { name: "Teams you can join" });
  const { dialog } = await openLeave(page, team.name, "membership");
  await dialog.getByRole("button", { name: "Leave team" }).click();
  await expect(others.getByRole("link", { name: team.name })).toBeFocused();
  await expect(yours.getByText(team.name)).toHaveCount(0);

  await others.getByRole("button", { name: `Join ${team.name}` }).click();
  await expect(
    yours.getByRole("link", { name: team.name, exact: true }),
  ).toBeFocused();
  await hide(owner, team.key);
});

test("leaving a private team from its page opens Teams, and the team is gone from the lists", async ({
  page,
}) => {
  const { member, team } = await joinedTeam("private");
  await openSignedIn(page, member.api, `/teams/${team.key}`);
  const { dialog } = await openLeave(page, team.name);
  await expect(dialog).toContainText("unless someone adds you");
  await dialog.getByRole("button", { name: "Leave team" }).click();
  await expect(page).toHaveURL("/teams");
  await expect(
    page.getByRole("main").getByRole("heading", { name: "Teams", level: 1 }),
  ).toBeFocused();
  await expect(
    page.getByRole("link", { name: team.name, exact: true }),
  ).toHaveCount(0);
});

test("a refusal to leave shows in the dialog, and leaving a private team under Teams focuses the page heading", async ({
  page,
}) => {
  const { owner, member, team } = await joinedTeam("private");
  const other = await owner.api.request(createTeamRoute, {
    body: {
      key: `M${team.key.slice(1)}`,
      name: `${team.name} B`,
      visibility: "private",
    },
  });
  await owner.api.request(setProjectMemberRoute, {
    params: { key: other.key, actorId: member.user.id },
    body: { role: "member" },
  });
  await openSignedIn(page, member.api, "/teams");
  const { actions, dialog } = await openLeave(page, other.name, "membership");
  const refused = (url: URL) =>
    url.pathname === `/api/v1/projects/${other.key}/members/${member.user.id}`;
  await page.route(refused, (route) =>
    route.fulfill({
      status: 404,
      contentType: problemMediaType,
      json: {
        type: problemType("not-found"),
        title: "Not found",
        status: 404,
      },
    }),
  );
  await dialog.getByRole("button", { name: "Leave team" }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "You are no longer a member of this team.",
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(actions).toBeFocused();

  const again = await openLeave(page, team.name, "membership");
  await again.dialog.getByRole("button", { name: "Leave team" }).click();
  await expect(again.dialog).toHaveCount(0);
  await expect(
    page.getByRole("main").getByRole("heading", { name: "Teams", level: 1 }),
  ).toBeFocused();
  await expect(
    page.getByRole("link", { name: team.name, exact: true }),
  ).toHaveCount(0);
});

test("removing a member and deleting a label ask first and keep the focus on the page", async ({
  page,
}) => {
  const { owner, member, team } = await joinedTeam("private");
  await owner.api.request(createLabelRoute, {
    body: { name: "Fragile", color: "#5e6ad2", projectId: team.id },
  });
  const settings = `/teams/${team.key}/settings`;
  await openSignedIn(page, owner.api, `${settings}/members`);
  for (const { region, button, confirm, says } of [
    {
      region: "Members",
      button: `Remove ${member.user.displayName}`,
      confirm: "Remove",
      says: "They can no longer see its tasks.",
    },
    {
      region: "Labels",
      button: "Delete label Fragile",
      confirm: "Delete",
      says: "archived tasks too",
    },
  ]) {
    if (region === "Labels") await page.goto(`${settings}/labels`);
    const section = page.getByRole("region", { name: region });
    const opens = section.getByRole("button", { name: button });
    const dialog = page.getByRole("dialog");
    await opens.click();
    await expect(dialog).toContainText(says);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(opens).toBeFocused();
    await opens.click();
    await dialog.getByRole("button", { name: confirm, exact: true }).click();
    await expect(opens).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    await expect(section.getByRole("heading", { name: region })).toBeFocused();
  }
  const members = await owner.api.requestAll(listProjectMembersRoute, {
    params: { key: team.key },
  });
  expect(members.map(({ actor }) => actor.id)).toEqual([owner.user.id]);
  const labels = await owner.api.requestAll(listLabelsRoute, {
    query: { project: team.key },
  });
  expect(labels.map(({ name }) => name)).not.toContain("Fragile");
});

for (const input of ["keyboard", "mouse"] as const) {
  test(`with the ${input}, the dialog that removes a member from a private team counts the open tasks assigned to them and links to those tasks`, async ({
    page,
  }) => {
    const { owner, member, team } = await joinedTeam("private");
    const { data: statuses } = await owner.api.request(listStatusesRoute, {
      params: { key: team.key },
    });
    const newTask = (title: string, person: typeof member, type: string) =>
      owner.api.request(createTaskRoute, {
        body: {
          projectId: team.id,
          title,
          assigneeId: person.user.id,
          statusId: statuses.find((status) => status.type === type)?.id,
        },
      });
    await newTask("Mow the meadow", member, "unstarted");
    await newTask("Mend the fence", member, "completed");
    await newTask("Oil the gate", owner, "started");
    await openSignedIn(page, owner.api);
    const dialog = page.getByRole("dialog");
    const { displayName } = member.user;
    const open = async () => {
      const remove = page.getByRole("button", {
        name: `Remove ${displayName}`,
      });
      if (input === "mouse") return remove.click();
      await remove.focus();
      await page.keyboard.press("Enter");
    };
    await page.goto(`/teams/${team.key}/settings/members`);
    await open();
    await expect(dialog.getByRole("status")).toHaveText(
      `1 open task here is assigned to ${displayName}.`,
    );
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await newTask("Rake the hay", member, "started");
    await open();
    await expect(dialog.getByRole("status")).toHaveText(
      `2 open tasks here are assigned to ${displayName}.`,
    );
    const link = dialog.getByRole("link", { name: "2 open tasks" });
    if (input === "mouse") await link.click();
    else {
      await link.focus();
      await page.keyboard.press("Enter");
    }
    await expect(page).toHaveURL(
      `/teams/${team.key}?assignee=${member.user.id}`,
    );
    const main = page.getByRole("main");
    await expect(main.getByText("Mow the meadow")).toBeVisible();
    await expect(main.getByText("Rake the hay")).toBeVisible();
    await expect(main.getByText("Oil the gate")).toHaveCount(0);
  });
}

test("the dialog that removes a member says when no open task is assigned to them, and leaves the count out in a public team", async ({
  page,
}) => {
  const { owner, member, team } = await joinedTeam("private");
  await owner.api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Oil the gate",
      assigneeId: owner.user.id,
      delegateId: member.user.id,
    },
  });
  await openSignedIn(page, owner.api, `/teams/${team.key}/settings/members`);
  const { displayName } = member.user;
  const remove = page.getByRole("button", { name: `Remove ${displayName}` });
  const dialog = page.getByRole("dialog");
  await remove.click();
  await expect(dialog.getByRole("status")).toHaveText(
    `No open tasks here are assigned to ${displayName}.`,
  );
  await expect(dialog.getByRole("link")).toHaveCount(0);

  await owner.api.request(updateTeamRoute, {
    params: { key: team.key },
    body: { visibility: "public" },
  });
  await page.reload();
  await remove.click();
  await expect(dialog).toContainText("tasks assigned to them stay assigned");
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await hide(owner, team.key);
});

test("after a failed count, the dialog that removes a member opens again with the count under way and not with the old error", async ({
  page,
}) => {
  const { owner, member, team } = await joinedTeam("private");
  await openSignedIn(page, owner.api, `/teams/${team.key}/settings/members`);
  const { displayName } = member.user;
  const remove = page.getByRole("button", { name: `Remove ${displayName}` });
  const dialog = page.getByRole("dialog");
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const count = dialog.getByRole("status");
  await remove.click();
  await expect(count).toContainText("No open tasks");
  await cancel.click();

  const openTasks = /\/api\/v1\/tasks\?.*open=true/;
  await page.route(openTasks, (route) =>
    route.fulfill({
      status: 403,
      contentType: problemMediaType,
      json: { type: problemType("forbidden"), title: "Not now", status: 403 },
    }),
  );
  await remove.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await cancel.click();

  await page.unroute(openTasks);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(openTasks, async (route) => {
    await held;
    await route.fallback();
  });
  await remove.click();
  await expect(count).toHaveText("Counting open tasks…");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  release();
  await expect(count).toContainText("No open tasks");
});

test("at 390 pixels the New label and New status fields use the width of the form", async ({
  page,
}) => {
  const { owner, team } = await joinedTeam("private");
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, owner.api, `/teams/${team.key}/settings`);
  const main = page.getByRole("main");
  const reference = main.getByRole("textbox", { name: "Name", exact: true });
  await expect(reference).toBeVisible();
  const width = (await boxesOf(reference))[0].width;
  for (const [section, name] of [
    ["statuses", "New status"],
    ["labels", "New label"],
  ] as const) {
    await page.goto(`/teams/${team.key}/settings/${section}`);
    const field = main.getByRole("textbox", { name, exact: true });
    await expect
      .poll(async () => {
        const [input] = await boxesOf(field);
        return input.width - width;
      })
      .toBe(0);
  }
});

test("a long team name without spaces wraps inside the dialog title", async ({
  page,
}) => {
  const { owner, team } = await joinedTeam("private");
  const name = "W".repeat(100);
  await owner.api.request(updateTeamRoute, {
    params: { key: team.key },
    body: { name },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, owner.api, `/teams/${team.key}`);
  const { dialog } = await openLeave(page, name);
  const title = dialog.getByRole("heading", { name: `Leave ${name}?` });
  await expect
    .poll(async () => {
      const [heading, frame] = await boxesOf(title, dialog);
      return heading.x + heading.width <= frame.x + frame.width;
    })
    .toBe(true);
});
