import { randomUUID } from "node:crypto";
import {
  archiveOutcomeRoute,
  ChatTarget,
  createCommentRoute,
  createDependencyRoute,
  createFavoriteRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createTeamChatIntegrationRoute,
  deleteTeamRoute,
  getTeamDeletionPreviewRoute,
  joinTeamRoute,
  listDeletedTeamsRoute,
  listProjectsRoute,
  meRoute,
  restoreTeamRoute,
  setProjectMemberRoute,
  updateOutcomeRoute,
  updateProjectRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import { withDatabase } from "./acceptance/world.ts";
import { changeCheckAnswered, stopFollowingChanges } from "./api.ts";
import { test } from "./empty-workspace.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const listPath = listDeletedTeamsRoute.path;
type Team = Awaited<ReturnType<typeof makeTeam>>;

function makeTeam(api: Client) {
  const key = `R${uniqueSuffix(8).toUpperCase()}`;
  return api.request(createProjectRoute, {
    body: { key, name: `Garden ${key}` },
  });
}

async function remove(api: Client, { key }: Team) {
  const { token } = await api.request(getTeamDeletionPreviewRoute, {
    params: { key },
  });
  return api.request(deleteTeamRoute, {
    params: { key },
    body: { key, token },
    headers: { "idempotency-key": randomUUID() },
  });
}

function restore(api: Client, { id }: Team, generation: number) {
  return api.request(restoreTeamRoute, {
    params: { id },
    body: { generation },
    headers: { "idempotency-key": randomUUID() },
  });
}

async function personalTeam() {
  const { api, project } = await workspace();
  const owner = await newReader(api, project);
  return { api: owner.api, team: await makeTeam(owner.api) };
}

async function teammate(manager: Client, team: Team) {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await manager.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  return reader;
}

const mine = (page: Page) => page.getByRole("region", { name: "Your teams" });
const recent = (page: Page) =>
  page.getByRole("region", { name: "Recently deleted" });
const reopen = (page: Page, team: Team) =>
  recent(page).getByRole("button", { name: `Restore team ${team.name}` });
const modal = (page: Page, team: Team) =>
  page.getByRole("dialog", { name: `Restore ${team.name}?` });
const confirm = (page: Page, team: Team) =>
  modal(page, team).getByRole("button", { name: "Restore team" });
const notice = (page: Page, message: string) =>
  page.getByRole("status").filter({ hasText: message });

test.describe("Recently deleted", () => {
  test.use({ serviceWorkers: "block" });

  for (const width of [1280, 390]) {
    test(`the keyboard restores a deleted team at ${width} pixels`, async ({
      page,
      context,
    }) => {
      const { api, team } = await personalTeam();
      const deleted = await remove(api, team);
      const another = await makeTeam(api);
      await remove(api, another);
      await page.route(
        (url) => url.pathname === listPath,
        (route) => {
          const url = new URL(route.request().url());
          url.searchParams.set("limit", "1");
          return route.fallback({ url: url.href });
        },
      );
      await page.setViewportSize({ width, height: 844 });
      await openSignedIn(page, api, "/teams");
      await expect(reopen(page, another)).toBeVisible();
      const row = recent(page)
        .getByRole("listitem")
        .filter({ hasText: team.name });
      await expect(row.getByText(team.key, { exact: true })).toBeVisible();
      await expect(row.getByRole("img", { name: "Private" })).toBeVisible();
      await expect(row.locator("time")).toHaveAttribute(
        "datetime",
        deleted.deletionDeadline,
      );
      await moveFocusTo(page, "Tab", reopen(page, team));
      await page.keyboard.press("Enter");
      await expect(modal(page, team)).toHaveAccessibleDescription(
        /Previous members, including agents.*projects again.*Webhooks and channels will stay paused/,
      );
      await expect(
        modal(page, team).getByRole("button", { name: "Cancel" }),
      ).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(reopen(page, team)).toBeFocused();
      await page.keyboard.press("Enter");
      if (width === 390) {
        await setWorkerOffline(context, true);
        await expect(confirm(page, team)).toHaveAccessibleDescription(
          "You're offline",
        );
        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
        await expect(modal(page, team)).toBeVisible();
        expect(await api.requestAll(listDeletedTeamsRoute)).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: team.id })]),
        );
        await setWorkerOffline(context, false);
        await expect(confirm(page, team)).toBeEnabled();
      } else {
        await page.keyboard.press("Tab");
      }
      await expect(confirm(page, team)).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(
        mine(page).getByRole("link", { name: team.name, exact: true }),
      ).toBeFocused();
      await expect(notice(page, `${team.name} restored`)).toBeAttached();
      await expect(reopen(page, team)).toHaveCount(0);
    });
  }

  test("retrying after a lost restore answer restores the team once", async ({
    page,
    context,
  }) => {
    const { api, team } = await personalTeam();
    await remove(api, team);
    await openSignedIn(page, api, "/teams");
    const keys: (string | undefined)[] = [];
    const statuses: number[] = [];
    await page.route(`**${listPath}/${team.id}/restore`, async (route) => {
      keys.push(route.request().headers()["idempotency-key"]);
      const response = await fetchFromItsOwnAddress(route, context);
      statuses.push(response.status());
      if (statuses.length === 1) await route.abort("connectionreset");
      else await route.fulfill({ response });
    });
    await reopen(page, team).click();
    await confirm(page, team).click();
    await expect(modal(page, team).getByRole("alert")).toBeVisible();
    await expect(confirm(page, team)).toBeEnabled();
    const retried = page.waitForResponse((response) =>
      response.url().endsWith(`${listPath}/${team.id}/restore`),
    );
    await confirm(page, team).click();
    await retried;
    expect(keys).toEqual([expect.any(String), keys[0]]);
    expect(statuses).toEqual([200, 200]);
    await expect(notice(page, `${team.name} restored`)).toBeAttached();
    const activity = await withDatabase((db) =>
      db.query(
        "select type from event where project_id = $1 and type = 'project.restored'",
        [team.id],
      ),
    );
    expect(activity.rows).toHaveLength(1);
  });

  test("a deleted private team stays hidden from an unjoined workspace owner and its only member can restore it", async ({
    emptyWorkspace: { page, url },
  }) => {
    const owner = await workspace(url);
    const { api } = await newReader(owner.api, owner.project, undefined, url);
    const team = await makeTeam(api);
    await remove(api, team);
    const response = page.waitForResponse(
      (r) => new URL(r.url()).pathname === listPath,
    );
    await openSignedIn(page, owner.api, "/teams");
    expect((await response).status()).toBe(200);
    await expect(reopen(page, team)).toHaveCount(0);
    await openSignedIn(page, api, "/teams");
    await reopen(page, team).click();
    await confirm(page, team).click();
    await expect(
      mine(page).getByRole("link", { name: team.name, exact: true }),
    ).toBeVisible();
    await expect(notice(page, `${team.name} restored`)).toBeAttached();
  });

  test("a changed team is read again and a team past its deadline goes away", async ({
    page,
  }) => {
    const { api, team } = await personalTeam();
    const first = await remove(api, team);
    await openSignedIn(page, api, "/teams");
    await reopen(page, team).click();
    await restore(api, team, first.generation);
    const latest = await remove(api, team);
    const conflict = page.waitForResponse(
      (response) =>
        response.status() === 409 && response.url().endsWith("/restore"),
    );
    await confirm(page, team).click();
    await conflict;
    await expect(notice(page, "The team changed.")).toBeVisible();
    await expect(reopen(page, team)).toBeFocused();
    await expect(recent(page).locator("time")).toHaveAttribute(
      "datetime",
      latest.deletionDeadline,
    );

    await reopen(page, team).click();
    await withDatabase((db) =>
      db.query(
        "update project set deleted_at = now() - interval '31 days', deletion_deadline = now() - interval '1 day' where id = $1",
        [team.id],
      ),
    );
    const expired = page.waitForResponse(
      (response) =>
        response.status() === 404 && response.url().endsWith("/restore"),
    );
    await confirm(page, team).click();
    await expired;
    await expect(
      notice(page, `${team.name} can no longer be restored.`),
    ).toBeVisible();
    await expect(recent(page)).toHaveCount(0);
  });

  for (const status of [403, 404]) {
    test(`the Teams page works when the deleted teams list answers ${status}`, async ({
      page,
    }) => {
      const { api, team } = await personalTeam();
      await page.route(
        (url) => url.pathname === listPath,
        (route) => route.fulfill({ status, body: "Unavailable" }),
      );
      const refused = page.waitForResponse(
        (response) =>
          response.url().includes(listPath) && response.status() === status,
      );
      await openSignedIn(page, api, "/teams");
      await (await refused).finished();
      await changeCheckAnswered(page);
      await expect(
        mine(page).getByRole("link", { name: team.name, exact: true }),
      ).toBeVisible();
      await expect(recent(page)).toHaveCount(0);
      await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
    });
  }

  test("a deleted teams list error is local and can be retried", async ({
    page,
  }) => {
    const { api, team } = await personalTeam();
    await remove(api, team);
    const unavailable = (url: URL) => url.pathname === listPath;
    await page.route(unavailable, (route) => route.fulfill({ status: 500 }));
    await stopFollowingChanges(page);
    await openSignedIn(page, api, "/teams");
    await expect(mine(page)).toBeVisible();
    await expect(recent(page).getByRole("alert")).toBeVisible({
      timeout: 10_000,
    });
    await page.unroute(unavailable);
    await recent(page).getByRole("button", { name: "Try again" }).click();
    await expect(reopen(page, team)).toBeVisible();
    await expect(recent(page).getByRole("alert")).toHaveCount(0);
  });

  test("a person who never joined a private team cannot see it before, during, or after deletion", async ({
    page,
  }) => {
    const { api, project } = await workspace();
    const reader = await newReader(api, project);
    const owner = await newReader(api, project);
    const team = await makeTeam(owner.api);
    const invisible = async () => {
      await openSignedIn(page, reader.api, "/teams");
      await expect(
        mine(page).getByRole("link", { name: project.name, exact: true }),
      ).toBeVisible();
      await expect(page.getByText(team.name, { exact: true })).toHaveCount(0);
      expect(await reader.api.requestAll(listDeletedTeamsRoute)).toEqual([]);
    };
    await invisible();
    const deleted = await remove(owner.api, team);
    await invisible();
    await page.goto(`/teams/${team.key}`);
    await expect(
      page.getByRole("heading", { name: "Not found" }),
    ).toBeVisible();
    await restore(owner.api, team, deleted.generation);
    await invisible();
  });
});

async function openWithWorker(
  page: Page,
  api: Parameters<typeof openSignedIn>[1],
  path: string,
) {
  await page.goto("/sign-in");
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller !== null),
    )
    .toBe(true);
  await openSignedIn(page, api, path);
}

const missing = (page: Page) =>
  page.getByRole("heading", { name: "Not found", exact: true });
const main = (page: Page) => page.getByRole("main");
const nav = (page: Page) => page.getByRole("navigation", { name: "Main" });
const favorite = (page: Page, team: Team) =>
  nav(page)
    .getByRole("list", { name: "Favorites" })
    .getByRole("link", { name: team.name });
const teamLink = (page: Page, team: Team) =>
  nav(page).getByRole("link", { name: team.name, exact: true });

async function pin(api: Client, team: Team) {
  await api.request(createFavoriteRoute, {
    body: { type: "team", id: team.id },
  });
}

test("the open task keeps its draft while My tasks and navigation follow deletion and restore", async ({
  context,
  page,
}) => {
  const { api: manager, team } = await personalTeam();
  const { api } = await teammate(manager, team);
  await pin(api, team);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: `Plant seedlings ${team.key}`,
      assigneeId: (await api.request(meRoute)).id,
    },
  });
  const taskPath = `/tasks/${task.identifier}`;
  const list = await context.newPage();
  await openWithWorker(page, api, taskPath);
  const title = main(page).getByRole("heading", { name: task.title });
  await expect(title).toBeVisible();
  const comment = page.getByRole("textbox", { name: "Comment", exact: true });
  const draft = "Set the seedlings by the east window.";
  await comment.fill(draft);
  await openSignedIn(list, api);
  const listed = main(list).getByRole("link", { name: new RegExp(task.title) });
  await expect(listed).toBeVisible();
  await expect(favorite(list, team)).toBeVisible();

  const deleted = await remove(manager, team);
  await page.bringToFront();
  await expect(missing(page)).toBeVisible({ timeout: 12_000 });
  await expect(title).toHaveCount(0);
  await expect(
    page.getByRole("textbox", { name: "Unsent comment" }),
  ).toHaveValue(draft);
  await expect(
    page.getByRole("button", { name: "Copy unsent comment" }),
  ).toBeVisible();
  await list.bringToFront();
  await expect(teamLink(list, team)).toHaveCount(0, { timeout: 12_000 });
  await expect(listed).toHaveCount(0);
  await expect(favorite(list, team)).toHaveCount(0);
  await list.getByRole("button", { name: "Command menu" }).click();
  const command = list.getByRole("dialog", { name: "Command menu" });
  await expect(
    command.getByRole("option", { name: `Go to ${team.name}` }),
  ).toHaveCount(0);
  await command.getByRole("combobox").fill(task.title);
  await expect(command.getByRole("status")).toContainText("No results");
  await list.keyboard.press("Escape");

  await restore(manager, team, deleted.generation);
  await expect(listed).toBeVisible({ timeout: 12_000 });
  await expect(favorite(list, team)).toBeVisible();
  await page.bringToFront();
  await expect(title).toBeVisible({ timeout: 12_000 });
  await expect(comment).toHaveText(draft);
  await expect(page).toHaveURL(taskPath);
  await expect(list).toHaveURL("/my-tasks/assigned");
});

test("an earlier answer cannot return a deleted team to another tab or to saved answers", async ({
  context,
  page,
}) => {
  const { api, team } = await personalTeam();
  await pin(api, team);
  const path = `/teams/${team.key}`;
  await openWithWorker(page, api, path);
  await expect(favorite(page, team)).toBeVisible();
  const other = await context.newPage();
  await openSignedIn(other, api);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const url = "/api/v1/favorites?limit=17";
  let intercepted = false;
  await context.route(`**${url}`, async (route) => {
    if (intercepted) return route.fallback();
    intercepted = true;
    expect(route.request().serviceWorker()).not.toBeNull();
    const before = await fetchFromItsOwnAddress(route, context);
    expect(await before.text()).toContain(team.name);
    held.resolve();
    await release.promise;
    await route.fulfill({ response: before });
  });
  const answer = other.evaluate(async (path) => {
    const { id } = await (await fetch("/api/v1/me")).json();
    const headers = { "Resolay-Expected-User": id };
    return (await fetch(path, { headers })).json();
  }, url);
  try {
    await held.promise;
    await remove(api, team);
    await page.bringToFront();
    await expect(missing(page)).toBeVisible({ timeout: 12_000 });
  } finally {
    release.resolve();
  }
  expect(JSON.stringify(await answer)).not.toContain(team.name);
  await expect
    .poll(() =>
      other.evaluate(async (teamName) => {
        const paths = (await caches.keys()).filter((name) =>
          name.startsWith("resolay-api-"),
        );
        const found: string[] = [];
        for (const path of paths) {
          const cache = await caches.open(path);
          for (const key of await cache.keys()) {
            if ((await (await cache.match(key))?.text())?.includes(teamName))
              found.push(key.url);
          }
        }
        return found;
      }, team.name),
    )
    .toEqual([]);
});

test("an offline team stays visible until reconnect, and then stays gone on another offline visit", async ({
  context,
  page,
}) => {
  const { api, team } = await personalTeam();
  const path = `/teams/${team.key}`;
  await openWithWorker(page, api, path);
  const link = teamLink(page, team);
  await expect(link).toBeVisible();
  await setWorkerOffline(context, true);
  const deleted = await remove(api, team);
  await expect(link).toBeVisible();
  const online = changeCheckAnswered(page);
  await setWorkerOffline(context, false);
  await online;
  await expect(missing(page)).toBeVisible({ timeout: 12_000 });
  await expect(link).toHaveCount(0);
  await setWorkerOffline(context, true);
  await page.goto("/my-tasks/assigned");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expect(link).toHaveCount(0);
  await setWorkerOffline(context, false);
  await page.goto(path);
  await expect(missing(page)).toBeVisible();
  await restore(api, team, deleted.generation);
  await expect(link).toBeVisible({ timeout: 12_000 });
  await expect(missing(page)).toHaveCount(0);
  await expect(page).toHaveURL(path);
});

const settings = (team: Team) => `/teams/${team.key}/settings/delete-team`;
const deletion = (page: Page) => page.getByRole("dialog", { name: /^Delete / });
const trigger = (page: Page) =>
  page.getByRole("button", { name: "Delete team" });
const submit = (page: Page) =>
  deletion(page).getByRole("button", { name: "Delete team" });
const teamsHeading = (page: Page) =>
  page.getByRole("heading", { name: "Teams", exact: true });

async function enterKey(page: Page, team: Team) {
  await trigger(page).click();
  await deletion(page)
    .getByLabel(`Type ${team.key} to confirm.`)
    .fill(team.key);
}

test.describe("Delete team", () => {
  test.use({ serviceWorkers: "block", timezoneId: "UTC" });

  test("the counts have space between columns on wide screens and stack on narrow ones", async ({
    page,
  }) => {
    const { api, team } = await personalTeam();
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: team.id, title: "Check the gate" },
    });
    await api.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { body: "The latch is loose." },
    });
    await page.setViewportSize({ width: 1280, height: 844 });
    await openSignedIn(page, api, settings(team));
    await trigger(page).click();
    const dialog = deletion(page);
    const terms = dialog.getByRole("term");
    const counts = dialog.getByRole("definition");
    await expect(terms).toHaveText(["Open tasks", "Comments", "People"]);
    await expect(counts).toHaveText(["1", "1", "1"]);
    const [open, one, comments, people] = await boxesOf(
      terms.nth(0),
      counts.nth(0),
      terms.nth(1),
      terms.nth(2),
    );

    await resizeApp(page, { width: 390, height: 844 });
    const [narrowOpen, narrowComments] = await boxesOf(
      terms.nth(0),
      terms.nth(1),
    );
    expect(comments.y).toBe(open.y);
    expect(comments.x - (one.x + one.width)).toBeGreaterThanOrEqual(24);
    expect(people.y - (open.y + open.height)).toBe(8);
    expect(narrowComments.x).toBe(narrowOpen.x);
    expect(narrowComments.y - (narrowOpen.y + narrowOpen.height)).toBe(8);
    await expectNoHorizontalScroll(page);
  });

  test("a deleted participant must be restored and removed before deleting the lead team", async ({
    page,
  }) => {
    const { api, team } = await personalTeam();
    const other = await makeTeam(api);
    const item = await api.request(createOutcomeRoute, {
      body: { name: "Planting", leadTeamId: team.id, teamIds: [other.id] },
    });
    const deleted = await remove(api, other);
    await openSignedIn(page, api, settings(team));
    await trigger(page).click();
    const dialog = deletion(page);
    await expect(dialog).toContainText(
      "Restore the other teams from Recently deleted and remove them from this project first.",
    );
    await expect(dialog).not.toContainText(other.name);
    await expect(submit(page)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await restore(api, other, deleted.generation);
    await api.request(updateOutcomeRoute, {
      params: { id: item.id },
      body: { teamIds: [team.id] },
    });
    await remove(api, other);
    await enterKey(page, team);
    await expect(dialog).toHaveAccessibleDescription(
      /This will delete 1 project with the team\./,
    );
    await submit(page).click();
    await expect(recent(page)).toContainText(
      "1 project will be restored with this team.",
    );
  });

  for (const width of [1280, 390]) {
    test(`the keyboard deletes and restores active and archived projects at ${width} pixels`, async ({
      page,
      browser,
    }) => {
      const { api, team } = await personalTeam();
      const reader = await teammate(api, team);
      const create = (name: string) =>
        api.request(createOutcomeRoute, {
          body: { name, leadTeamId: team.id },
        });
      const active = await create(`Planting ${team.key}`);
      const archived = await create("Harvest");
      await api.request(archiveOutcomeRoute, { params: { id: archived.id } });
      await reader.api.request(createFavoriteRoute, {
        body: { type: "outcome", id: active.id },
      });
      const tab = await browser.newPage();
      const path = `/project/${active.id}`;
      const ready = changeCheckAnswered(tab);
      await openSignedIn(tab, reader.api, path);
      await ready;
      const name = tab.getByRole("textbox", { name: "Project name" });
      const pinned = nav(tab).getByRole("link", { name: active.name });
      const menu = tab.getByRole("dialog", { name: "Command menu" });
      const search = async () => {
        await tab.keyboard.press("Control+k");
        await menu.getByRole("combobox").fill(active.name);
      };
      const jump = menu.getByRole("option", {
        name: `Go to project: ${active.name}`,
      });
      await expect(name).toHaveValue(active.name);
      await expect(pinned).toBeVisible();
      await search();
      await expect(jump).toBeVisible();
      await tab.keyboard.press("Escape");
      await page.setViewportSize({ width, height: 844 });
      await openSignedIn(page, api, `/teams/${team.key}/settings/general`);
      if (width === 390) {
        const settingsButton = page.getByRole("button", {
          name: "Settings",
          exact: true,
        });
        await moveFocusTo(page, "Tab", settingsButton);
        await page.keyboard.press("Enter");
      }
      const settingsNav = page.getByRole("navigation", { name: "Settings" });
      const deleteTeamLink = settingsNav.getByRole("link", {
        name: "Delete team",
        exact: true,
      });
      await moveFocusTo(page, "Tab", deleteTeamLink);
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(settings(team));
      await expect(
        page.getByRole("heading", { name: "Delete team", level: 1 }),
      ).toBeVisible();
      await moveFocusTo(page, "Tab", trigger(page));
      await page.keyboard.press("Enter");
      const dialog = deletion(page);
      await expect(dialog).toHaveAccessibleDescription(
        `Everyone will lose access now. This will delete 2 projects with the team. You can restore the team and its projects for 30 days in Teams > Recently deleted. After that, its projects, tasks, comments and settings will be permanently removed. Logs, backups and sent messages may keep copies. The key ${team.key} stays reserved.`,
      );
      await expect(dialog.getByRole("term")).toHaveText([
        "Projects to delete with this team",
        "People",
      ]);
      await expect(dialog.getByRole("definition")).toHaveText(["2", "2"]);
      await expect(dialog.getByRole("listitem")).toHaveText([
        `${archived.name} (archived)`,
        active.name,
      ]);
      await expect(dialog.getByRole("link")).toHaveCount(0);
      await expectNoHorizontalScroll(page);
      await page.keyboard.press("Tab");
      await page.keyboard.type(team.key);
      await moveFocusTo(page, "Tab", submit(page));
      await page.keyboard.press("Enter");
      const message = "2 projects will be restored with this team.";
      await expect(recent(page)).toContainText(message);
      await tab.bringToFront();
      await expect(missing(tab)).toBeVisible({ timeout: 12000 });
      await expect(name).toHaveCount(0);
      await expect(pinned).toHaveCount(0);
      await search();
      await expect(menu.getByRole("status")).toContainText("No results");
      await expect(jump).toHaveCount(0);
      await tab.keyboard.press("Escape");
      await page.bringToFront();
      await moveFocusTo(page, "Tab", reopen(page, team));
      await page.keyboard.press("Enter");
      await expect(modal(page, team)).toContainText(message);
      await moveFocusTo(page, "Tab", confirm(page, team));
      await page.keyboard.press("Enter");
      await expect(notice(page, `${team.name} restored`)).toBeAttached();
      await tab.bringToFront();
      await expect(name).toHaveValue(active.name, { timeout: 12000 });
      await expect(tab).toHaveURL(path);
      await expect(pinned).toBeVisible();
      await search();
      await expect(jump).toBeVisible();
      await tab.close();
    });

    test(`the keyboard deletes a team and returns to Teams at ${width} pixels`, async ({
      page,
      context,
    }) => {
      const { api, team } = await personalTeam();
      await pin(api, team);
      await page.setViewportSize({ width, height: 844 });
      await stopFollowingChanges(page);
      await openSignedIn(page, api, `/teams/${team.key}/settings/general`);
      if (width === 390) {
        const settingsButton = page.getByRole("button", {
          name: "Settings",
          exact: true,
        });
        await moveFocusTo(page, "Tab", settingsButton);
        await page.keyboard.press("Enter");
      }
      const settingsNav = page.getByRole("navigation", { name: "Settings" });
      const deleteTeamLink = settingsNav.getByRole("link", {
        name: "Delete team",
        exact: true,
      });
      await moveFocusTo(page, "Tab", deleteTeamLink);
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(settings(team));
      await expect(
        page.getByRole("heading", { name: "Delete team", level: 1 }),
      ).toBeVisible();
      await moveFocusTo(page, "Tab", trigger(page));
      await setWorkerOffline(context, true);
      await expect(trigger(page)).toHaveAccessibleDescription("You're offline");
      await page.keyboard.press("Enter");
      await expect(deletion(page)).toHaveCount(0);
      await setWorkerOffline(context, false);
      await expect(trigger(page)).toBeEnabled();
      await page.keyboard.press("Enter");
      const dialog = deletion(page);
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      await expect(dialog).toHaveAccessibleName(
        `Delete ${team.name} (${team.key})?`,
      );
      await expect(dialog).toHaveAccessibleDescription(
        /Everyone will lose access now.*30 days.*Recently deleted.*permanently removed.*Logs, backups and sent messages.*stays reserved/,
      );
      await expect(cancel).toBeFocused();
      await expect(dialog.getByRole("term")).toHaveText(["People"]);
      await expect(dialog.getByRole("definition")).toHaveText("1");
      await expect(dialog).toContainText(
        "Webhooks and channels stop now and stay paused after a restore.",
      );
      await expect(
        dialog.getByText("Personal views and favorites for this team go too."),
      ).toBeVisible();
      await expectNoHorizontalScroll(page);
      if (width === 390) {
        const [first, second] = await boxesOf(cancel, submit(page));
        expect(second.y).toBeGreaterThanOrEqual(first.y + first.height);
      }
      await page.keyboard.press("Escape");
      await expect(trigger(page)).toBeFocused();
      await page.keyboard.press("Enter");
      const field = dialog.getByLabel(`Type ${team.key} to confirm.`);
      await expect(field).toBeVisible();
      await page.keyboard.press("Tab");
      await expect(field).toBeFocused();
      for (const wrong of ["OTHER", team.key.toLowerCase()]) {
        await page.keyboard.type(wrong);
        await expect(submit(page)).toBeDisabled();
        await page.keyboard.press("Control+a");
      }
      await context.grantPermissions(["clipboard-write", "clipboard-read"]);
      await page.evaluate(
        (key) => navigator.clipboard.writeText(key),
        team.key,
      );
      await page.keyboard.press("Control+v");
      await expect(submit(page)).toBeEnabled();
      await page.keyboard.press("Enter");
      await expect(field).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(cancel).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(submit(page)).toBeFocused();
      const receipt = page.waitForResponse((r) =>
        r.url().endsWith(`/${team.key}/delete`),
      );
      await page.keyboard.press("Enter");
      const { deletionDeadline } = await (await receipt).json();
      await expect(teamsHeading(page)).toBeFocused();
      const until = new Date(deletionDeadline).toLocaleString("en-US", {
        dateStyle: "medium",
        timeStyle: "long",
        timeZone: "UTC",
      });
      await expect(
        notice(page, `${team.name} deleted. Restore before ${until}.`),
      ).toBeAttached();
      await expect(reopen(page, team)).toBeVisible();
      await expect(mine(page).getByText(team.name)).toHaveCount(0);
      if (width === 1280) {
        await expect(teamLink(page, team)).toHaveCount(0);
        await expect(favorite(page, team)).toHaveCount(0);
        await page.keyboard.press("Control+k");
        const menu = page.getByRole("dialog", { name: "Command menu" });
        await expect(menu).toBeVisible();
        await expect(
          menu.getByRole("option", { name: `Go to ${team.name}` }),
        ).toHaveCount(0);
        await page.keyboard.press("Escape");
      }
      await reopen(page, team).click();
      await confirm(page, team).click();
      await expect(notice(page, `${team.name} restored`)).toBeAttached();
      await page.goto(settings(team));
      await expect(trigger(page)).toBeEnabled();
    });

    test(`resolve a project lead and task links before deleting at ${width} pixels`, async ({
      page,
    }) => {
      const { api, team } = await personalTeam();
      const other = await makeTeam(api);
      await api.request(createTeamChatIntegrationRoute, {
        params: { key: team.key },
        body: {
          target: ChatTarget.parse(ChatTarget.options[0]),
          url: "http://127.0.0.1:9/channel",
        },
      });
      const project = await api.request(createOutcomeRoute, {
        body: { name: "Planting", leadTeamId: team.id, teamIds: [other.id] },
      });
      const { task: parent } = await api.request(createTaskRoute, {
        body: { projectId: other.id, title: "Prepare the garden" },
      });
      const { task: child } = await api.request(createTaskRoute, {
        body: { projectId: team.id, title: "Plant bulbs", parentId: parent.id },
      });
      await api.request(createDependencyRoute, {
        params: { ref: child.id },
        body: { blockerId: parent.id },
      });
      await page.setViewportSize({ width, height: 844 });
      await openSignedIn(page, api, settings(team));
      const dialog = deletion(page);
      await trigger(page).click();
      await expect(dialog.getByRole("textbox")).toHaveCount(0);
      await expect(dialog).toContainText(
        `${project.name}. Choose another lead team first.`,
      );
      await expect(dialog).toContainText("is a sub-task of");
      await expect(dialog).toContainText("blocks");
      await expect(dialog.getByRole("link")).toHaveCount(5);
      await expectNoHorizontalScroll(page);
      await dialog.getByRole("link", { name: project.name }).click();
      if (width === 390)
        await page.getByRole("button", { name: "Properties" }).click();
      await page
        .getByRole("button", { name: `Lead team: ${team.name}` })
        .click();
      await page
        .getByRole("menuitem", { name: `${other.name} (${other.key})` })
        .click();
      await expect(
        page.getByRole("button", { name: `Lead team: ${other.name}` }),
      ).toBeVisible();
      await page.goBack();
      await trigger(page).click();
      await expect(dialog.getByRole("link")).toHaveCount(4);
      await dialog
        .getByRole("listitem")
        .filter({ hasText: "blocks" })
        .getByRole("link", { name: new RegExp(child.identifier) })
        .click();
      const drop = page.getByRole("button", {
        name: `Remove ${parent.identifier}`,
      });
      await drop.click();
      await expect(drop).toHaveCount(0);
      await page.goBack();
      await trigger(page).click();
      await expect(dialog.getByRole("link")).toHaveCount(2);
      await dialog
        .getByRole("link", { name: new RegExp(child.identifier) })
        .click();
      await page.getByRole("button", { name: "Task actions" }).click();
      await page.getByRole("menuitem", { name: "Remove parent" }).click();
      await expect(page.getByText("Sub-task of")).toHaveCount(0);
      await page.goBack();
      await trigger(page).press("Enter");
      await expect(dialog.getByRole("term")).toHaveText([
        "Open tasks",
        "Shared projects",
        "People",
        "Chat channels",
      ]);
      await expect(dialog).toContainText(
        "Webhooks and channels stop now and stay paused after a restore.",
      );
      await page.keyboard.press("Tab");
      await page.keyboard.type(team.key);
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await expect(submit(page)).toBeFocused();
      await page.keyboard.press("Enter");
      await reopen(page, team).click();
      await confirm(page, team).click();
      await expect(notice(page, `${team.name} restored`)).toBeAttached();
    });
  }

  test("the dialog counts only readable links and asks a member of both teams to review hidden ones", async ({
    page,
  }) => {
    const { api, team } = await personalTeam();
    const { api: owner } = await workspace();
    const project = await makeTeam(owner);
    await owner.request(joinTeamRoute, { params: { key: team.key } });
    const { task } = await owner.request(createTaskRoute, {
      body: { projectId: project.id, title: "Hidden plan" },
    });
    await owner.request(createTaskRoute, {
      body: { projectId: team.id, title: "Bulbs", parentId: task.id },
    });
    await openSignedIn(page, api, settings(team));
    await trigger(page).click();
    await expect(deletion(page).getByRole("listitem")).toHaveText([
      "Ask someone who belongs to both teams to review hidden links.",
    ]);
    await expect(deletion(page)).not.toContainText(task.title);
    await expect(deletion(page).getByRole("textbox")).toHaveCount(0);
    await page.keyboard.press("Escape");
    const other = await makeTeam(api);
    const { task: parent } = await api.request(createTaskRoute, {
      body: { projectId: other.id, title: "Planting" },
    });
    for (let i = 0; i < 51; i++)
      await api.request(createTaskRoute, {
        body: { projectId: team.id, title: `Bed ${i}`, parentId: parent.id },
      });
    await trigger(page).click();
    await expect(deletion(page).getByRole("link")).toHaveCount(100);
    await expect(deletion(page)).toContainText("and 1 more");
    await expect(deletion(page)).not.toContainText(task.title);
  });

  for (const pending of [false, true]) {
    test(`Back keeps the other team's settings when deletion is ${pending ? "pending" : "armed"}`, async ({
      page,
    }) => {
      const { api, team } = await personalTeam();
      const other = await makeTeam(api);
      await openSignedIn(page, api, settings(other));
      const sidebar = page.getByRole("navigation", { name: "Settings" });
      const link = sidebar.getByRole("link", { name: team.name });
      await link.click();
      const general = `/teams/${team.key}/settings/general`;
      await expect(page).toHaveURL(general);
      await sidebar
        .getByRole("link", { name: "Delete team", exact: true })
        .click();
      await expect(page).toHaveURL(settings(team));
      await expect(
        page.getByText(`${team.key} · ${team.name}`, { exact: true }),
      ).toBeVisible();
      await enterKey(page, team);
      await expect(submit(page)).toBeEnabled();
      const release = Promise.withResolvers<void>();
      try {
        if (pending) {
          const path = `**/teams/${team.key}/delete`;
          await page.route(path, async (route) => {
            await release.promise;
            await route.fallback();
          });
          const sent = page.waitForRequest(path);
          await submit(page).click();
          await sent;
        }
        await page.goBack();
        await expect(page).toHaveURL(general);
        await page.goBack();
        await expect(page).toHaveURL(settings(other));
        await expect(
          page.getByText(`${other.key} · ${other.name}`, { exact: true }),
        ).toBeAttached();
        if (pending) {
          const refreshed = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === listProjectsRoute.path,
          );
          release.resolve();
          await refreshed;
          await expect(link).toHaveCount(0);
          await expect(page).toHaveURL(settings(other));
        }
        await expect(deletion(page)).toHaveCount(0);
        await trigger(page).click();
        await expect(
          deletion(page).getByLabel(`Type ${other.key} to confirm.`),
        ).toHaveValue("");
      } finally {
        release.resolve();
      }
    });
  }

  test("a deleted team leaves Your teams before the next list arrives", async ({
    page,
  }) => {
    const { api, team } = await personalTeam();
    await stopFollowingChanges(page);
    await openSignedIn(page, api, settings(team));
    await enterKey(page, team);
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    await page.route(
      (url) => url.pathname === listProjectsRoute.path,
      async (route) => {
        held.resolve();
        await release.promise;
        await route.fallback();
      },
    );
    try {
      await submit(page).click();
      await held.promise;
      await expect(reopen(page, team)).toBeVisible();
      await expect(
        mine(page).getByRole("link", { name: team.name, exact: true }),
      ).toHaveCount(0);
      await expect(teamLink(page, team)).toHaveCount(0);
    } finally {
      release.resolve();
    }
  });

  test("a replay after restoration announces no restore deadline", async ({
    page,
    context,
  }) => {
    const { api, team } = await personalTeam();
    await openSignedIn(page, api, settings(team));
    await enterKey(page, team);
    await page.route(
      `**/teams/${team.key}/delete`,
      async (route) => {
        const receipt = await fetchFromItsOwnAddress(route, context);
        await restore(api, team, (await receipt.json()).generation);
        await route.abort("connectionreset");
      },
      { times: 1 },
    );
    await submit(page).click();
    await expect(deletion(page).getByRole("alert")).toBeVisible();
    const replay = page.waitForResponse((response) =>
      response.url().endsWith("/delete"),
    );
    await submit(page).click();
    expect((await replay).headers()["idempotency-replayed"]).toBe("true");
    await expect(teamsHeading(page)).toBeFocused();
    await expect(
      mine(page).getByRole("link", { name: team.name, exact: true }),
    ).toBeVisible();
    await expect(notice(page, "Restore before")).toHaveCount(0);
  });

  test("a dropped preview can be retried in the dialog or after closing it", async ({
    page,
  }) => {
    const { api, team } = await personalTeam();
    await openSignedIn(page, api, settings(team));
    await page.route(
      "**/deletion-preview",
      (route) => route.abort("connectionreset"),
      { times: 2 },
    );
    await trigger(page).click();
    const dialog = deletion(page);
    await expect(dialog.getByRole("alert")).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(trigger(page)).toBeEnabled();
    await trigger(page).click();
    const retry = dialog.getByRole("button", { name: "Try again" });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(dialog.getByLabel(`Type ${team.key} to confirm.`)).toHaveValue(
      "",
    );
  });

  test("a new preview replaces the old name and key and requires confirmation again", async ({
    page,
  }) => {
    const { api, team } = await personalTeam();
    const other = await makeTeam(api);
    const create = (name: string) =>
      api.request(createOutcomeRoute, { body: { name, leadTeamId: team.id } });
    const original = await create("Garden");
    for (let i = 0; i < 12; i++) await create(`Planting ${i}`);
    await page.setViewportSize({ width: 390, height: 844 });
    await openSignedIn(page, api, settings(team));
    await enterKey(page, team);
    const names = deletion(page).getByRole("listitem");
    await expect(names).toHaveCount(13);
    await expect(names.first()).toHaveText("Garden");
    await api.request(updateOutcomeRoute, {
      params: { id: original.id },
      body: { leadTeamId: other.id, teamIds: [other.id] },
    });
    await create("Harvest");
    const updated = await api.request(updateProjectRoute, {
      params: { key: team.key },
      body: { key: `N${uniqueSuffix().toUpperCase()}`, name: "Nursery" },
    });
    const conflict = page.waitForResponse(
      (r) => r.status() === 409 && r.url().endsWith("/delete"),
    );
    await submit(page).click();
    const { preview } = await (await conflict).json();
    await expect(deletion(page).getByRole("status")).toContainText(
      "The team changed.",
    );
    await expect(deletion(page)).toHaveAccessibleName(
      `Delete Nursery (${updated.key})?`,
    );
    await expect(names).toHaveCount(13);
    await expect(names.first()).toHaveText("Harvest");
    await expect(names.filter({ hasText: "Garden" })).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    const field = deletion(page).getByLabel(`Type ${updated.key} to confirm.`);
    await expect(field).toHaveValue("");
    await expect(submit(page)).toBeDisabled();
    const list = deletion(page).getByRole("list");
    await expect
      .poll(() =>
        list.evaluate((element) => element.scrollHeight - element.clientHeight),
      )
      .toBeGreaterThan(0);
    await field.fill(updated.key);
    const [input, button] = await boxesOf(field, submit(page));
    await expect(field).toBeInViewport({ ratio: 1 - 1 / input.height });
    await moveFocusTo(page, "Tab", submit(page));
    await expect(submit(page)).toBeInViewport({ ratio: 1 - 1 / button.height });
    const retried = page.waitForRequest((request) =>
      request.url().endsWith("/delete"),
    );
    await page.keyboard.press("Enter");
    expect((await retried).postDataJSON()).toEqual({
      key: updated.key,
      token: preview.token,
    });
    await expect(reopen(page, updated)).toBeVisible();
  });

  test("a lost answer replays the same receipt with one deletion", async ({
    page,
    context,
  }) => {
    const { api, team } = await personalTeam();
    await openSignedIn(page, api, settings(team));
    await enterKey(page, team);
    const keys: (string | undefined)[] = [];
    const receipts: unknown[] = [];
    await page.route(`**/teams/${team.key}/delete`, async (route) => {
      keys.push(route.request().headers()["idempotency-key"]);
      const response = await fetchFromItsOwnAddress(route, context);
      receipts.push(await response.json());
      if (keys.length === 1) await route.abort("connectionreset");
      else await route.fulfill({ response });
    });
    await submit(page).click();
    await expect(deletion(page).getByRole("alert")).toBeVisible();
    await expect(submit(page)).toBeEnabled();
    const retry = page.waitForResponse((r) => r.url().endsWith("/delete"));
    await submit(page).click();
    await retry;
    expect(keys).toEqual([expect.any(String), keys[0]]);
    expect(receipts).toEqual([
      expect.objectContaining({ generation: 1 }),
      receipts[0],
    ]);
    await expect(reopen(page, team)).toBeVisible();
    const activity = await withDatabase((db) =>
      db.query(
        "select type from event where project_id = $1 and type = 'project.deleted'",
        [team.id],
      ),
    );
    expect(activity.rows).toHaveLength(1);
  });

  test("a manager who loses access to settings sees why deletion was refused", async ({
    page,
  }) => {
    const { api, project } = await workspace();
    const owner = await newReader(api, project);
    const team = await makeTeam(owner.api);
    await openSignedIn(page, owner.api, settings(team));
    await enterKey(page, team);
    await api.request(joinTeamRoute, { params: { key: team.key } });
    await api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: owner.user.id },
      body: { role: "member" },
    });
    await submit(page).click();
    await expect(deletion(page).getByRole("alert")).toHaveText(
      "Only someone who manages this team can delete it.",
    );
    await expect(deletion(page).getByRole("textbox")).toHaveCount(0);
  });

  test("a team deleted elsewhere takes the manager back to Teams", async ({
    page,
  }) => {
    const { api, team } = await personalTeam();
    await openSignedIn(page, api, settings(team));
    await enterKey(page, team);
    await remove(api, team);
    await submit(page).click();
    await expect(teamsHeading(page)).toBeFocused();
    await expect(reopen(page, team)).toBeVisible();
  });

  test("deleting the last team leaves Create team available", async ({
    emptyWorkspace: { page, url },
  }) => {
    const { api, project } = await workspace(url);
    await openSignedIn(page, api, settings(project));
    await enterKey(page, project);
    await submit(page).click();
    await expect(reopen(page, project)).toBeVisible();
    expect(await api.requestAll(listProjectsRoute)).toEqual([]);
    await nav(page).getByRole("button", { name: "Create team" }).click();
    await expect(
      page.getByRole("dialog", { name: "Create team" }),
    ).toBeVisible();
  });
});
