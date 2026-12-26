import { randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import {
  createAgentRoute,
  createTeamRoute,
  setProjectMemberRoute,
  type TeamVisibility,
  updateTeamRoute,
  updateUserRoute,
} from "@resolay/schema";
import { admin } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ serviceWorkers: "block", ...unrecorded });

async function teamWithAgent(
  visibility: TeamVisibility,
  names: { member?: string; agent?: string } = {},
) {
  const { api, project } = await workspace();
  const suffix = randomBytes(4).toString("hex");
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
  await signIn(page, member.credentials);
  await page.goto(`/teams/${team.key}`);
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

test("a visitor of a public team opens the same list from the team's page and from the command menu", async ({
  page,
}) => {
  const { api, project, team, member, agent } = await teamWithAgent("public");
  const visitor = await newReader(api, project);
  await signIn(page, visitor.credentials);
  await page.goto(`/teams/${team.key}`);
  await membersLink(page).click();
  const { people, agents, manage } = lists(page);
  await expect(people).toHaveCount(2);
  await expect(people.last()).toContainText(member.user.displayName);
  await expect(agents).toContainText([agent.displayName]);
  await expect(manage).toHaveCount(0);

  await page.goto("/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await menu.getByRole("combobox").fill(`members ${team.name}`);
  await expect(menu.getByRole("option").first()).toHaveText(
    `Go to members of ${team.name}`,
  );
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/teams/${team.key}/members`);
  await expect(people).toHaveCount(2);
  await api.request(updateTeamRoute, {
    params: { key: team.key },
    body: { visibility: "private" },
  });
});

test("an admin of the team gets a link from the list to the members in the settings", async ({
  page,
}) => {
  const { team, member } = await teamWithAgent("private");
  await signIn(page, admin);
  await page.goto(`/teams/${team.key}/members`);
  const { people, manage } = lists(page);
  await expect(people).toHaveCount(2);
  await manage.click();
  await expect(page).toHaveURL(`/teams/${team.key}/settings#members`);
  const section = page.getByRole("region", { name: "Members", exact: true });
  await expect(section.getByRole("heading", { name: "Members" })).toBeFocused();
  await expect(
    section.getByLabel(`Role of ${member.user.displayName}`),
  ).toHaveValue("member");
});

test("a person who cannot open the team gets Not found at the address of its list", async ({
  page,
}) => {
  const { api, project, team } = await teamWithAgent("private");
  const outsider = await newReader(api, project);
  await signIn(page, outsider.credentials);
  await page.goto(`/teams/${team.key}/members`);
  await expect(
    page.getByRole("main").getByRole("heading", { name: "Not found" }),
  ).toBeVisible();
  await expect(page.getByText(team.name)).toHaveCount(0);
});

test("the search finds a member by name or handle, and a suspended person is not in the list", async ({
  page,
}) => {
  const { api, project, team, member, agent } = await teamWithAgent("private");
  const suspended = await newReader(api, project);
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: suspended.user.id },
    body: { role: "member" },
  });
  await api.request(updateUserRoute, {
    params: { id: suspended.user.id },
    body: { deactivated: true },
  });
  await signIn(page, member.credentials);
  await page.goto(`/teams/${team.key}/members`);
  const { people, agents } = lists(page);
  const search = page.getByRole("searchbox", { name: "Search members" });
  await expect(agents).toHaveCount(1);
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
  await expect(people.getByText(suspended.user.displayName)).toHaveCount(0);
});

test("at 390 pixels the list opens from the team's page, and long names wrap beside the role without a sideways scroll", async ({
  page,
}) => {
  const { team, member } = await teamWithAgent("private", {
    member: "W".repeat(100),
    agent: "M".repeat(100),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, member.credentials);
  await page.goto(`/teams/${team.key}`);
  await membersLink(page).click();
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
