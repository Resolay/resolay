import type { Page } from "@playwright/test";
import {
  createAgentRoute,
  createTeamRoute,
  setProjectMemberRoute,
  type TeamVisibility,
  updateAgentRoute,
  updateTeamRoute,
  updateUserRoute,
} from "@resolay/schema";
import { admin, uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ serviceWorkers: "block", ...unrecorded });

async function teamWithAgent(
  visibility: TeamVisibility,
  names: { member?: string; agent?: string } = {},
) {
  const { api, project } = await workspace();
  const suffix = uniqueSuffix(8);
  const team = await api.request(createTeamRoute, {
    body: {
      key: `P${suffix.toUpperCase()}`,
      name: `Orchard ${suffix}`,
      visibility,
    },
  });
  const member = await newReader(api, project, names.member);
  const agent = await api.request(createAgentRoute, {
    body: {
      handle: `picker-${suffix}`,
      displayName: names.agent ?? `Picker ${suffix}`,
    },
  });
  for (const { id } of [member.user, agent])
    await api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: id },
      body: { role: "member" },
    });
  return { api, project, team, member, agent };
}

function lists(page: Page) {
  const main = page.getByRole("main");
  const of = (name: string) =>
    main.getByRole("region", { name, exact: true }).getByRole("listitem");
  return {
    people: of("People"),
    agents: of("Agents"),
    manage: main.getByRole("link", { name: "Manage members" }),
  };
}

function membersLink(page: Page) {
  return page
    .getByRole("main")
    .getByRole("link", { name: "Members", exact: true });
}

test("a member opens the list from the team's page by key and finds people before agents, each agent with its owner, and no way to change them", async ({
  page,
}) => {
  const { team, member, agent } = await teamWithAgent("private");
  await openSignedIn(page, member.api, `/teams/${team.key}`);
  await membersLink(page).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/teams/${team.key}/members`);
  await expect(membersLink(page)).toHaveAttribute("aria-current", "page");
  await expect(membersLink(page)).toBeFocused();
  const { people, agents, manage } = lists(page);
  await expect(people).toHaveText([
    `${admin.displayName} @${admin.handle}Team owner`,
    `${member.user.displayName} @${member.user.handle}Member`,
  ]);
  await expect(agents).toHaveText([
    `${agent.displayName} · agent of ${admin.displayName} @${agent.handle}Member`,
  ]);
  await expect(
    page.getByRole("main").getByRole("heading", { level: 2 }),
  ).toHaveText(["People", "Agents"]);
  await expect(manage).toHaveCount(0);
});

test("a visitor of a public team opens the same list from the team's page", async ({
  page,
}) => {
  const { api, project, team, member, agent } = await teamWithAgent("public");
  const visitor = await newReader(api, project);
  await openSignedIn(page, visitor.api, `/teams/${team.key}`);
  await membersLink(page).click();
  const { people, agents, manage } = lists(page);
  await expect(people).toHaveCount(2);
  await expect(people.last()).toContainText(member.user.displayName);
  await expect(agents).toContainText([agent.displayName]);
  await expect(manage).toHaveCount(0);
  await api.request(updateTeamRoute, {
    params: { key: team.key },
    body: { visibility: "private" },
  });
});

test("an admin of the team gets a link from the list to the members in the settings", async ({
  page,
}) => {
  const { api, team, member } = await teamWithAgent("private");
  await openSignedIn(page, api, `/teams/${team.key}/members`);
  const { people, manage } = lists(page);
  await expect(people).toHaveCount(2);
  await manage.click();
  await expect(page).toHaveURL(`/teams/${team.key}/settings/members`);
  const section = page.getByRole("region", { name: "Members", exact: true });
  await expect(
    section.getByRole("heading", { name: "Members", level: 1 }),
  ).toBeInViewport();
  await expect(
    page
      .getByRole("navigation", { name: "Settings" })
      .getByRole("list", { name: team.name, exact: true })
      .getByRole("link", { name: "Members", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(
    section.getByLabel(`Role of ${member.user.displayName}`),
  ).toHaveValue("member");
});

test("a person who cannot open the team gets Not found at the address of its list", async ({
  page,
}) => {
  const { api, project, team } = await teamWithAgent("private");
  const outsider = await newReader(api, project);
  await openSignedIn(page, outsider.api, `/teams/${team.key}/members`);
  await expect(
    page.getByRole("main").getByRole("heading", { name: "Not found" }),
  ).toBeVisible();
  await expect(page.getByText(team.name)).toHaveCount(0);
});

test("the search finds active and suspended members in their sections", async ({
  page,
}) => {
  const { api, project, team, member, agent } = await teamWithAgent("private");
  const suspended = await newReader(api, project, "Suspended Person");
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: suspended.user.id },
    body: { role: "member" },
  });
  await api.request(updateUserRoute, {
    params: { id: suspended.user.id },
    body: { deactivated: true },
  });
  const suffix = uniqueSuffix(8);
  const suspendedAgent = await api.request(createAgentRoute, {
    body: {
      handle: `suspended-agent-${suffix}`,
      displayName: "Suspended Agent",
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: suspendedAgent.id },
    body: { role: "member" },
  });
  await api.request(updateAgentRoute, {
    params: { id: suspendedAgent.id },
    body: { deactivated: true },
  });
  await openSignedIn(page, member.api, `/teams/${team.key}/members`);
  const { people, agents } = lists(page);
  const suspendedList = page
    .getByRole("main")
    .getByRole("region", { name: "Suspended", exact: true })
    .getByRole("listitem");
  const search = page.getByRole("searchbox", { name: "Search members" });
  await expect(agents).toHaveCount(1);
  await expect(people.getByText(suspended.user.displayName)).toHaveCount(0);
  await expect(agents.getByText(suspendedAgent.displayName)).toHaveCount(0);
  await expect(suspendedList).toHaveText([
    `${suspendedAgent.displayName} · agent of ${admin.displayName} @${suspendedAgent.handle}Member`,
    `${suspended.user.displayName} @${suspended.user.handle}Member`,
  ]);
  await expect(
    suspendedList.getByText(suspendedAgent.displayName, { exact: true }),
  ).toHaveClass("text-ink-muted");
  await expect(
    suspendedList.getByText(suspended.user.displayName, { exact: true }),
  ).toHaveClass("text-ink-muted");
  await search.fill(suspendedAgent.handle);
  await expect(people).toHaveCount(0);
  await expect(agents).toHaveCount(0);
  await expect(suspendedList).toContainText(suspendedAgent.displayName);
  await expect(page.getByText("No members match.")).toHaveCount(0);
  await search.fill(suspended.user.displayName.toUpperCase());
  await expect(people).toHaveCount(0);
  await expect(suspendedList).toContainText(suspended.user.displayName);
  await expect(page.getByText("No members match.")).toHaveCount(0);
  await search.fill(`@${agent.handle}`);
  await expect(people).toHaveCount(0);
  await expect(agents).toHaveCount(1);
  await search.fill(member.user.displayName.toUpperCase());
  await expect(agents).toHaveCount(0);
  await expect(people).toContainText([member.user.displayName]);
  await search.fill("nobody has this name");
  await expect(page.getByText("No members match.")).toBeVisible();
  await search.fill("");
  await expect(agents).toHaveCount(1);
  await expect(people).toHaveCount(2);
  await expect(suspendedList).toHaveCount(2);

  const ordinary = await teamWithAgent("private");
  await openSignedIn(page, ordinary.api, `/teams/${ordinary.team.key}/members`);
  await expect(
    page.getByRole("region", { name: "Suspended", exact: true }),
  ).toHaveCount(0);
});

test("at 390 pixels the list opens from the team's page, and long names wrap beside the role without a sideways scroll", async ({
  page,
}) => {
  const { team, member } = await teamWithAgent("private", {
    member: "W".repeat(100),
    agent: "M".repeat(100),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, member.api, `/teams/${team.key}`);
  await page
    .getByRole("button", { name: `${team.name} page actions`, exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Members" }).click();
  const { people, agents } = lists(page);
  await expect(people).toHaveCount(2);
  for (const item of [people.last(), agents]) {
    await expect(item.getByText("Member", { exact: true })).toBeInViewport({
      ratio: 1,
    });
    await expect
      .poll(() => item.evaluate((el) => el.scrollWidth <= el.clientWidth))
      .toBe(true);
  }
  await expectNoHorizontalScroll(page);
});
