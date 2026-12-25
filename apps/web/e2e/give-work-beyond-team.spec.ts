import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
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
import { newReader, workspace } from "./people.ts";
import { chooseFromChip, openChip, propertyChip } from "./property-chips.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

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
  await expect(menu.getByText("Not in this team")).toBeVisible();
  const items = await menu.getByRole("menuitem").allTextContents();
  expect(items.indexOf(owner.user.displayName)).toBeGreaterThan(0);
  expect(items.indexOf(outsider.user.displayName)).toBeGreaterThan(
    items.indexOf(owner.user.displayName),
  );
  await page.keyboard.type(outsider.user.displayName);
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
  await expect(chipMenu.getByText("Not in this team")).toBeVisible();
  await chipMenu
    .getByRole("menuitem", { name: outsider.user.displayName, exact: true })
    .click();
  await dialog.getByRole("button", { name: "Create task" }).click();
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
  await page.keyboard.type(`@${outsider.user.handle.slice(0, 10)}`);
  const suggestions = page.getByRole("listbox");
  await expect(
    suggestions.getByRole("option", {
      name: new RegExp(outsider.user.displayName),
    }),
  ).toBeVisible();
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

if (process.env.RESOLAY_CAPTURE_BEYOND_TEAM === "1") {
  const outDir = join(process.cwd(), "captures", "give-work-beyond-team");

  for (const width of [390, 1280] as const) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`capture ${width}px ${colorScheme}`, async ({ browser }) => {
        mkdirSync(outDir, { recursive: true });
        const { outsider, task } = await setupTeam("public");
        const context = await browser.newContext({
          viewport: { width, height: width === 390 ? 844 : 720 },
          colorScheme,
        });
        const page = await context.newPage();
        await signIn(page, outsider.credentials);
        await openTask(page, task.identifier);
        if (width === 390) {
          await page.getByRole("button", { name: "Properties" }).click();
        }

        await page.getByRole("button", { name: /^Assignee: / }).click();
        await expect(
          page.getByRole("menu").getByText("Not in this team"),
        ).toBeVisible();
        await page.screenshot({
          path: join(outDir, `assignee-${width}-${colorScheme}.png`),
          animations: "disabled",
        });
        await page.keyboard.press("Escape");

        await page.getByRole("button", { name: "Delegate to…" }).click();
        const dialog = page.getByRole("dialog", { name: "Delegate to…" });
        await expect(
          dialog.locator('optgroup[label="Not in this team"]'),
        ).toHaveCount(1);
        await page.screenshot({
          path: join(outDir, `delegate-${width}-${colorScheme}.png`),
          animations: "disabled",
        });
        await page.keyboard.press("Escape");

        const comment = page.getByLabel("Comment");
        await comment.scrollIntoViewIfNeeded();
        await comment.click();
        await page.keyboard.type("@");
        await expect(page.getByRole("listbox")).toBeVisible();
        await page.screenshot({
          path: join(outDir, `mention-${width}-${colorScheme}.png`),
          animations: "disabled",
        });
        await context.close();
      });
    }
  }
}
