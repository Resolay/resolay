import { randomBytes } from "node:crypto";
import {
  createCommentRoute,
  createTaskRoute,
  createTeamRoute,
  getTaskRoute,
  listNotificationsRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  type TeamKey,
  type TeamVisibility,
  updateTeamRoute,
} from "@resolay/schema";
import { expectNoHorizontalScroll } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, workspace } from "./people.ts";
import { chooseFromChip, openChip, propertyChip } from "./property-chips.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

const teamKeys: TeamKey[] = [];

test.afterEach(async () => {
  const { api } = await workspace();
  for (const key of teamKeys.splice(0)) {
    await api.request(updateTeamRoute, {
      params: { key },
      body: { visibility: "private" },
    });
  }
});

async function setupTeam(visibility: TeamVisibility) {
  const { api, project } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const owner = await newReader(api, project);
  const outsider = await newReader(api, project);
  const colleague = await newReader(api, project);
  const team = await owner.api.request(createTeamRoute, {
    body: { key: `B${suffix}`, name: `Beyond ${suffix}`, visibility },
  });
  teamKeys.push(team.key);
  const { task } = await owner.api.request(createTaskRoute, {
    body: { projectId: team.id, title: `Public work ${suffix}` },
  });
  const stored = () =>
    owner.api.request(getTaskRoute, { params: { ref: task.id }, query: {} });
  return { api, team, owner, outsider, colleague, task, stored };
}

async function openTask(page: Page, identifier: string) {
  await page.goto(`/tasks/${identifier}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

test("an unjoined person takes a public task by keyboard and creates one assigned to themselves", async ({
  page,
}) => {
  const { team, owner, outsider, task, stored } = await setupTeam("public");
  await signIn(page, outsider.credentials);
  await openTask(page, task.identifier);

  const assignee = page.getByRole("button", { name: /^Assignee: / });
  await expect(assignee).toHaveText("No assignee");
  await assignee.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const filter = menu.getByRole("searchbox", { name: "Filter people" });
  const hasFilter = await filter.isVisible();
  if (!hasFilter) {
    await expect(menu.getByText("Not in this team")).toBeVisible();
    const items = await menu.getByRole("menuitem").allTextContents();
    expect(items.indexOf(owner.user.displayName)).toBeGreaterThan(0);
    expect(items.indexOf(outsider.user.displayName)).toBeGreaterThan(
      items.indexOf(owner.user.displayName),
    );
  }
  await page.keyboard.type(outsider.user.displayName);
  if (hasFilter) await page.keyboard.press("ArrowDown");
  await expect(
    menu.getByRole("menuitem", {
      name: outsider.user.displayName,
      exact: true,
    }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(assignee).toHaveText(outsider.user.displayName);
  await expect
    .poll(async () => (await stored()).assigneeId)
    .toBe(outsider.user.id);

  await page.goto(`/teams/${team.key}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "New task" });
  await dialog.getByLabel("Title").fill("Picked up without joining");
  const chip = propertyChip(dialog, "Assignee");
  const chipMenu = await openChip(chip);
  const chipFilter = chipMenu.getByRole("searchbox", { name: "Filter people" });
  if (await chipFilter.isVisible()) {
    await chipFilter.fill(outsider.user.displayName);
  }
  await expect(chipMenu.getByText("Not in this team")).toBeVisible();
  await chipMenu
    .getByRole("menuitem", { name: outsider.user.displayName, exact: true })
    .click();
  await dialog.getByRole("button", { name: "Create task" }).click();
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${team.key}-\\d+$`));
  await expect(page.getByRole("button", { name: /^Assignee: / })).toHaveText(
    outsider.user.displayName,
  );
});

test("delegating in a public team offers people outside the team under Not in this team", async ({
  page,
}) => {
  const { owner, outsider, task, stored } = await setupTeam("public");
  await signIn(page, owner.credentials);
  await openTask(page, task.identifier);

  await page.getByRole("button", { name: "Delegate to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  const select = dialog.getByLabel("Delegate");
  await expect(
    select.locator('optgroup[label="Not in this team"] option', {
      hasText: outsider.user.displayName,
    }),
  ).toHaveCount(1);
  await select.selectOption({ label: outsider.user.displayName });
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => (await stored()).delegateId)
    .toBe(outsider.user.id);
});

test("a private team lists members only and explains when nobody else can take a delegation", async ({
  page,
}) => {
  const { owner, outsider, task } = await setupTeam("private");
  await signIn(page, owner.credentials);
  await openTask(page, task.identifier);

  const assignee = page.getByRole("button", { name: /^Assignee: / });
  await chooseFromChip(assignee, owner.user.displayName);
  await expect(assignee).toHaveText(owner.user.displayName);

  await assignee.click();
  const menu = page.getByRole("menu");
  await expect(menu.getByText("Not in this team")).toHaveCount(0);
  await expect(
    menu.getByRole("menuitem", { name: outsider.user.displayName }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Delegate to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await expect(
    dialog.getByText(
      "No other active members of this private team can take this task.",
    ),
  ).toBeVisible();
  await expect(dialog.getByText("Choose a member")).toHaveCount(0);
  await expect(
    dialog.getByRole("button", { name: "Delegate", exact: true }),
  ).toBeDisabled();
});

test("mentioning an unjoined person in a public team comment suggests and notifies them", async ({
  page,
}) => {
  const { owner, outsider, task } = await setupTeam("public");
  await signIn(page, owner.credentials);
  await openTask(page, task.identifier);

  const comment = page.getByLabel("Comment");
  await comment.click();
  await page.keyboard.type(`@${outsider.user.handle}`);
  const suggestions = page.getByRole("listbox");
  await expect(suggestions.getByRole("option")).toHaveCount(1);
  await expect(suggestions.getByRole("option")).toContainText(
    outsider.user.displayName,
  );
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(page.getByRole("region", { name: "Activity" })).toContainText(
    outsider.user.displayName,
  );

  await expect
    .poll(
      async () => {
        const { data } = await outsider.api.request(listNotificationsRoute, {
          query: { limit: 50 },
        });
        return data.some(
          (n) => n.task.id === task.id && n.type === "taskCommentMention",
        );
      },
      { timeout: 15_000 },
    )
    .toBe(true);
});

test("a mention of a former member still shows their name in the editor and view", async ({
  page,
}) => {
  const {
    api,
    team,
    owner,
    outsider: former,
    task,
  } = await setupTeam("private");
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: former.user.id },
    body: { role: "member" },
  });
  await owner.api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: `Handed off from @${former.user.handle}` },
  });
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: former.user.id },
  });

  await signIn(page, owner.credentials);
  await openTask(page, task.identifier);
  const activity = page.getByRole("region", { name: "Activity" });
  await expect(activity).toContainText(former.user.displayName);

  await activity.getByRole("button", { name: "Comment actions" }).click();
  await page.getByRole("menuitem", { name: "Edit…" }).click();
  await expect(
    activity.getByRole("textbox", { name: "Edit comment" }),
  ).toContainText(former.user.displayName);
});

test.describe("at 390 pixels", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("an unjoined person takes a task and delegates it without horizontal overflow", async ({
    page,
  }) => {
    const { outsider, colleague, task, stored } = await setupTeam("public");
    await signIn(page, outsider.credentials);
    await openTask(page, task.identifier);
    await page.getByRole("button", { name: "Properties" }).tap();
    const assignee = page.getByRole("button", { name: /^Assignee: / });
    await assignee.tap();
    const menu = page.getByRole("menu");
    await expect(menu.getByText("Not in this team")).toBeVisible();
    await expectNoHorizontalScroll(page);
    await menu
      .getByRole("menuitem", { name: outsider.user.displayName, exact: true })
      .tap();
    await expect(assignee).toHaveText(outsider.user.displayName);
    await expect
      .poll(async () => (await stored()).assigneeId)
      .toBe(outsider.user.id);

    await page.getByRole("button", { name: "Delegate to…" }).tap();
    const dialog = page.getByRole("dialog", { name: "Delegate to…" });
    const select = dialog.getByLabel("Delegate");
    await expect(
      select.locator('optgroup[label="Not in this team"] option', {
        hasText: colleague.user.displayName,
      }),
    ).toHaveCount(1);
    await expectNoHorizontalScroll(page);
    await select.selectOption({ label: colleague.user.displayName });
    await dialog.getByRole("button", { name: "Delegate", exact: true }).tap();
    await expect(dialog).toHaveCount(0);
    await expect
      .poll(async () => (await stored()).delegateId)
      .toBe(colleague.user.id);
  });
});

test("a kept draft keeps an unjoined assignee while workspace people are still loading", async ({
  page,
}) => {
  const { team, outsider } = await setupTeam("public");
  await signIn(page, outsider.credentials);
  await page.clock.install();
  await page.goto("/my-tasks/assigned");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "New task" });
  await dialog.getByLabel("Team").selectOption(team.id);
  await dialog.getByLabel("Title").fill("Kept outside assignee");
  const chip = propertyChip(dialog, "Assignee");
  const chipMenu = await openChip(chip);
  const chipFilter = chipMenu.getByRole("searchbox", { name: "Filter people" });
  if (await chipFilter.isVisible()) {
    await chipFilter.fill(outsider.user.displayName);
  }
  await chipMenu
    .getByRole("menuitem", { name: outsider.user.displayName, exact: true })
    .click();
  await expect(chip).toHaveAccessibleName(
    `Assignee: ${outsider.user.displayName}`,
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  let releaseActors!: () => void;
  const actorsHeld = new Promise<void>((resolve) => {
    releaseActors = resolve;
  });
  let actorsRequested!: () => void;
  const sawActorsRequest = new Promise<void>((resolve) => {
    actorsRequested = resolve;
  });
  await page.route(/\/api\/v1\/actors/, async (route) => {
    actorsRequested();
    await actorsHeld;
    await route.fallback();
  });

  await page.clock.fastForward(6 * 60_000);
  const membersLoaded = page.waitForResponse(
    (response) =>
      response.url().includes(`/projects/${team.key}/members`) &&
      response.status() === 200,
  );
  await page.keyboard.press("c");
  const reopened = page.getByRole("dialog", { name: "New task" });
  await expect(reopened).toBeVisible();
  await Promise.all([sawActorsRequest, membersLoaded]);
  await expect(
    reopened.getByRole("button", { name: "Create task" }),
  ).toBeDisabled();
  releaseActors();
  await expect(propertyChip(reopened, "Assignee")).toHaveAccessibleName(
    `Assignee: ${outsider.user.displayName}`,
  );
  await expect(
    reopened.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await reopened.getByRole("button", { name: "Create task" }).click();
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${team.key}-\\d+$`));
  await expect(page.getByRole("button", { name: /^Assignee: / })).toHaveText(
    outsider.user.displayName,
  );
});

test("assignee picker supports keyboard typeahead for small lists and filter navigation for more than 50 people", async ({
  page,
}) => {
  const { owner, outsider, task, stored } = await setupTeam("public");
  await signIn(page, owner.credentials);

  const twoActors = [owner.user, outsider.user].map((u) => ({
    id: u.id,
    kind: "human",
    handle: u.handle,
    displayName: u.displayName,
    ownerId: null,
    deactivatedAt: null,
  }));
  await page.route(/\/api\/v1\/actors/, (route) =>
    route.fulfill({ json: { data: twoActors, nextCursor: null } }),
  );
  await openTask(page, task.identifier);
  const assignee = page.getByRole("button", { name: /^Assignee: / });
  await assignee.focus();
  await page.keyboard.press("Enter");
  const smallMenu = page.getByRole("menu");
  await expect(
    smallMenu.getByRole("searchbox", { name: "Filter people" }),
  ).toHaveCount(0);
  await page.keyboard.type(outsider.user.displayName);
  await expect(
    smallMenu.getByRole("menuitem", {
      name: outsider.user.displayName,
      exact: true,
    }),
  ).toBeFocused();
  await page.keyboard.press("Escape");

  const manyActors = [
    ...twoActors,
    ...Array.from({ length: 55 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      kind: "human",
      handle: `person-${i + 1}`,
      displayName: `AAA Person ${String(i + 1).padStart(2, "0")}`,
      ownerId: null,
      deactivatedAt: null,
    })),
  ];
  await page.unroute(/\/api\/v1\/actors/);
  await page.route(/\/api\/v1\/actors/, (route) =>
    route.fulfill({ json: { data: manyActors, nextCursor: null } }),
  );
  const refreshed = page.waitForResponse(/\/api\/v1\/actors/);
  await page.clock.setFixedTime(Date.now() + 31_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await refreshed;

  await assignee.focus();
  await page.keyboard.press("Enter");
  const bigMenu = page.getByRole("menu");
  const filter = bigMenu.getByRole("searchbox", { name: "Filter people" });
  await expect(filter).toBeFocused();
  await page.keyboard.type(outsider.user.displayName);
  await page.keyboard.press("ArrowDown");
  const outsiderItem = bigMenu.getByRole("menuitem", {
    name: outsider.user.displayName,
    exact: true,
  });
  await expect(outsiderItem).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(filter).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(outsiderItem).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(assignee).toHaveText(outsider.user.displayName);
  await expect
    .poll(async () => (await stored()).assigneeId)
    .toBe(outsider.user.id);
});

test("Delegate resets to the placeholder when the chosen person disappears from the list", async ({
  page,
}) => {
  const { api, team, owner, outsider, task, stored } =
    await setupTeam("private");
  const suffix = randomBytes(3).toString("hex");
  const twin = await joinByInvite(api, {
    displayName: outsider.user.displayName,
    handle: `twin-${suffix}`,
    email: `twin-${suffix}@example.test`,
    password: passphrases.reader,
    role: "member",
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: outsider.user.id },
    body: { role: "member" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: twin.id },
    body: { role: "member" },
  });
  await signIn(page, owner.credentials);
  await openTask(page, task.identifier);

  await page.getByRole("button", { name: "Delegate to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  const select = dialog.getByLabel("Delegate");
  await expect(
    select.locator("option", {
      hasText: `${outsider.user.displayName} (@${outsider.user.handle})`,
    }),
  ).toHaveCount(1);
  await expect(
    select.locator("option", {
      hasText: `${twin.displayName} (@${twin.handle})`,
    }),
  ).toHaveCount(1);
  await select.selectOption(outsider.user.id);
  await expect(select).toHaveValue(outsider.user.id);

  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: outsider.user.id },
  });
  await page.clock.setFixedTime(Date.now() + 31_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await expect(select).toHaveValue("");
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(dialog).toBeVisible();
  expect((await stored()).delegateId).toBeNull();
});
