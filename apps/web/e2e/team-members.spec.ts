import type { Page } from "@playwright/test";
import {
  type ActorId,
  createAgentRoute,
  createStatusRoute,
  createTeamRoute,
  deleteStatusRoute,
  listProjectMembersRoute,
  listStatusesRoute,
  type ProjectRole,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  type TeamVisibility,
  updateAgentRoute,
  updateTeamRoute,
  updateUserRoute,
} from "@resolay/schema";
import { returnToWindow, watchReads } from "./api.ts";
import { expectFocusOn } from "./focus.ts";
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

async function memberPicker() {
  const { api, project } = await workspace();
  const key = `P${uniqueSuffix(8).toUpperCase()}`;
  const team = await api.request(createTeamRoute, {
    body: { key, name: `Orchard ${key}`, visibility: "private" },
  });
  const reader = (region: string) =>
    newReader(api, project, `Dispatch phone support for the ${region} region`);
  const people = await Promise.all([
    reader("North"),
    reader("South"),
    reader("West"),
  ]);
  const members = () =>
    api.requestAll(listProjectMembersRoute, { params: { key: team.key } });
  const memberWrite = (url: URL) =>
    url.pathname.startsWith(`/api/v1/projects/${team.key}/members/`);
  return {
    api,
    team,
    people,
    members,
    memberWrite,
    path: `/teams/${team.key}/settings/members`,
  };
}

function memberFields(page: Page) {
  const section = page.getByRole("region", { name: "Members", exact: true });
  return {
    section,
    person: section.getByLabel("Add member"),
    role: section.getByLabel("Role", { exact: true }),
    add: section.getByRole("button", { name: "Add", exact: true }),
  };
}

for (const width of [1280, 390]) {
  test.describe(`adding a team member at ${width} pixels`, () => {
    test.use({ viewport: { width, height: 844 } });

    test("Add clears the person and role, and pressing it again sends no membership write", async ({
      page,
    }) => {
      const { api, people, members, memberWrite, path } = await memberPicker();
      const [chosen, ...others] = people;
      const before = await members();
      const writes: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (request.method() === "PUT" && memberWrite(url))
          writes.push(url.pathname.split("/").at(-1) ?? "");
      });
      await openSignedIn(page, api, path);
      const { section, person, role, add } = memberFields(page);
      for (const { user } of others)
        await expect(
          person.locator(`option[value="${user.id}"]`),
        ).toBeAttached();
      await person.selectOption(chosen.user.id);
      await role.selectOption("admin");
      await add.click();
      await expect(
        section.getByLabel(`Role of ${chosen.user.displayName}`),
      ).toHaveValue("admin");
      await expect(
        person.locator(`option[value="${chosen.user.id}"]`),
      ).toHaveCount(0);
      await add.evaluate((button: HTMLButtonElement) => button.click());
      const after = await members();
      expect(writes).toEqual([chosen.user.id]);
      expect(after.map(({ actor }) => actor.id).sort()).toEqual(
        [...before.map(({ actor }) => actor.id), chosen.user.id].sort(),
      );
      await expect(person).toHaveValue("");
      await expect(role).toHaveValue("member");
      await expect(person).toBeFocused();
      await expect(add).toBeDisabled();
    });

    test("a failed Add keeps the chosen person and role", async ({ page }) => {
      const { api, people, members, memberWrite, path } = await memberPicker();
      const [chosen] = people;
      await page.route(memberWrite, (route) => route.fulfill({ status: 500 }));
      await openSignedIn(page, api, path);
      const { section, person, role, add } = memberFields(page);
      await person.selectOption(chosen.user.id);
      await role.selectOption("admin");
      await add.click();
      await expect(section.getByRole("alert")).toHaveText(
        "Internal Server Error",
      );
      await expect(person).toHaveValue(chosen.user.id);
      await expect(role).toHaveValue("admin");
      await expect(add).toBeEnabled();
      expect((await members()).map(({ actor }) => actor.id)).not.toContain(
        chosen.user.id,
      );
    });

    test("adding a person in another session clears that choice", async ({
      page,
    }) => {
      const { api, team, people, path } = await memberPicker();
      const [chosen, other, owner] = people;
      await api.request(setProjectMemberRoute, {
        params: { key: team.key, actorId: owner.user.id },
        body: { role: "admin" },
      });
      await openSignedIn(page, api, path);
      const { section, person, add } = memberFields(page);
      await person.selectOption(chosen.user.id);
      await owner.api.request(setProjectMemberRoute, {
        params: { key: team.key, actorId: chosen.user.id },
        body: { role: "member" },
      });
      await page.clock.setFixedTime(Date.now() + 31_000);
      await page.evaluate(() =>
        window.dispatchEvent(new Event("visibilitychange")),
      );
      await expect(
        section.getByLabel(`Role of ${chosen.user.displayName}`),
      ).toBeVisible();
      await expect(
        person.locator(`option[value="${other.user.id}"]`),
      ).toBeAttached();
      await expect(person).toHaveValue("");
      await expect(add).toBeDisabled();
    });

    test("a choice made while Add is pending stays after it succeeds", async ({
      page,
    }) => {
      const { api, people, memberWrite, path } = await memberPicker();
      const [first, next] = people;
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route(memberWrite, async (route) => {
        started.resolve();
        await release.promise;
        await route.fallback();
      });
      await openSignedIn(page, api, path);
      const { section, person, role, add } = memberFields(page);
      await person.selectOption(first.user.id);
      await role.selectOption("admin");
      await add.click();
      try {
        await started.promise;
        await person.selectOption(next.user.id);
      } finally {
        release.resolve();
      }
      await expect(
        section.getByLabel(`Role of ${first.user.displayName}`),
      ).toHaveValue("admin");
      await expect(add).toBeEnabled();
      await expect(person).toHaveValue(next.user.id);
      await expect(role).toHaveValue("member");
    });
  });
}

test("the role control keeps the focus, or hands it on, when another manager changes the team", async ({
  page,
}) => {
  const { api, team, people, members, path } = await memberPicker();
  const setRole = (actorId: ActorId, role: ProjectRole) =>
    api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId },
      body: { role },
    });
  for (const { user } of people) await setRole(user.id, "member");
  const [, first, second, third] = (await members()).map(({ actor }) => actor);
  const viewer = people.find(({ user }) => user.id === first?.id);
  if (!viewer || !second || !third) throw new Error("Expected four members");
  await setRole(viewer.user.id, "admin");
  await page.clock.install();
  const reads = watchReads(page, (request) =>
    request.url().includes("/api/v1/projects"),
  );
  await openSignedIn(page, viewer.api, path);
  const { section, person } = memberFields(page);
  const roleOf = ({ displayName }: { displayName: string }) =>
    section.getByLabel(`Role of ${displayName}`);
  const readAfter = async (write: () => Promise<unknown>) => {
    await reads.settled();
    await write();
    await page.clock.fastForward(31_000);
    await returnToWindow(page);
  };
  const remove = ({ id }: { id: ActorId }) =>
    readAfter(() =>
      api.request(removeProjectMemberRoute, {
        params: { key: team.key, actorId: id },
      }),
    );

  await roleOf(second).focus();
  await readAfter(() => setRole(second.id, "admin"));
  await expect(roleOf(second)).toHaveValue("admin");
  await expectFocusOn(roleOf(second));
  await remove(second);
  await expectFocusOn(roleOf(third));
  await remove(third);
  await expectFocusOn(roleOf(viewer.user));

  await readAfter(() => setRole(second.id, "member"));
  await roleOf(second).focus();
  await person.focus();
  await remove(second);
  await expect(roleOf(second)).toHaveCount(0);
  await expectFocusOn(person);

  await roleOf(viewer.user).focus();
  await readAfter(() => setRole(viewer.user.id, "member"));
  await expectFocusOn(
    page.getByRole("main").getByRole("heading", { name: "Members", level: 1 }),
  );
});

test("at 390 pixels team settings show both long names and handles in full", async ({
  page,
}) => {
  const { api, team, people, path } = await memberPicker();
  const [first, second] = people;
  for (const { user } of [first, second])
    await api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: user.id },
      body: { role: "member" },
    });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, api, path);
  const { section } = memberFields(page);
  for (const { user } of [first, second]) {
    const row = section.getByRole("listitem").filter({
      has: page.getByRole("button", { name: `Remove ${user.displayName}` }),
    });
    const handle = row.getByText(`@${user.handle}`, { exact: true });
    await handle.scrollIntoViewIfNeeded();
    await expect(row).toContainText(`${user.displayName} @${user.handle}`);
    await expect
      .poll(() =>
        handle.evaluate((element) => {
          const name = element.parentElement;
          if (!name) return false;
          const bounds = name.getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(name);
          return [...text.getClientRects()].every(
            (line) =>
              line.left >= bounds.left - 1 &&
              line.right <= bounds.right + 1 &&
              line.top >= bounds.top - 1 &&
              line.bottom <= bounds.bottom + 1,
          );
        }),
      )
      .toBe(true);
  }
  await expectNoHorizontalScroll(page);
});

test("deleting a status requires another choice when the selected destination is gone", async ({
  page,
}) => {
  const { api } = await workspace();
  const suffix = uniqueSuffix();
  const project = await api.request(createTeamRoute, {
    body: { key: `P${suffix.toUpperCase()}`, name: `Orchard ${suffix}` },
  });
  const params = { key: project.key };
  const source = await api.request(createStatusRoute, {
    params,
    body: { type: "started", name: `Review ${suffix}`, color: "#64748b" },
  });
  const destination = await api.request(createStatusRoute, {
    params,
    body: { type: "started", name: `Ready ${suffix}`, color: "#64748b" },
  });
  const { data: statuses } = await api.request(listStatusesRoute, { params });
  const other = statuses.find(
    ({ id }) => id !== source.id && id !== destination.id,
  );
  if (!other) throw new Error("Another status is available");
  await openSignedIn(page, api, `/teams/${project.key}/settings/statuses`);
  await page.getByRole("button", { name: `Delete ${source.name}` }).click();
  const dialog = page.getByRole("dialog", { name: `Delete ${source.name}` });
  const moveTo = dialog.getByLabel("Move tasks to");
  await moveTo.selectOption(destination.id);
  await api.request(deleteStatusRoute, {
    params: { id: destination.id },
    query: { moveTo: other.id },
  });
  await page.clock.setFixedTime(Date.now() + 31_000);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(moveTo.locator(`option[value="${destination.id}"]`)).toHaveCount(
    0,
  );
  await expect(moveTo).toHaveValue("");
  await dialog.getByRole("button", { name: "Delete status" }).click();
  await expect(dialog).toBeVisible();
  const { data: after } = await api.request(listStatusesRoute, { params });
  expect(after).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: source.id })]),
  );
});
