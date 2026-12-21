import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  deleteCommentRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi, answered } from "./api.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

const activityPath = /^\/api\/v1\/activity$/;

function goToActivity(page: Page) {
  return page.getByRole("navigation", { name: "Main" }).getByRole("link", {
    name: "Activity",
    exact: true,
  });
}

function entries(page: Page) {
  return page
    .getByRole("list", { name: "Activity entries" })
    .getByRole("listitem");
}

async function chooseActor(
  page: Page,
  actor: { displayName: string; handle: string },
) {
  await page.getByRole("button", { name: /^Actor/ }).click();
  await page
    .getByRole("menuitem", {
      name: `${actor.displayName} @${actor.handle}`,
      exact: true,
    })
    .click();
}

async function chooseKind(page: Page, name: string) {
  await page.getByRole("button", { name: /^Kind/ }).click();
  await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
  await page.keyboard.press("Escape");
}

test("workspace activity shows readable people and agents, URL filters, linked comments, pagination, retry and keyboard navigation at 390 px", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex");
  const shared = await api.request(createProjectRoute, {
    body: { name: "Shared activity", key: `A${suffix.toUpperCase()}` },
  });
  const reader = await newReader(api, shared);
  const writer = await newReader(api, shared);
  const privateTeam = await writer.api.request(createProjectRoute, {
    body: { name: "Private activity", key: `B${suffix.toUpperCase()}` },
  });
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Activity reporter", handle: `reporter-${suffix}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: shared.key, actorId: agent.id },
    body: { role: "member" },
  });
  const reporter = await agentApi(agent);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: shared.key },
  });
  const todo = statuses.find(({ type }) => type === "unstarted");
  const started = statuses.find(({ type }) => type === "started");
  if (!todo || !started)
    throw new Error("Expected Todo and In Progress statuses");
  const title = `Check ${"longtasktitle".repeat(16)}`;
  const { task } = await writer.api.request(createTaskRoute, {
    body: { projectId: shared.id, title, statusId: todo.id },
  });
  const params = { ref: task.id };
  const target = await writer.api.request(createCommentRoute, {
    params,
    body: { body: "**Review** the activity feed." },
  });
  for (let start = 0; start < 51; start += 5) {
    await Promise.all(
      Array.from({ length: Math.min(5, 51 - start) }, (_, index) =>
        writer.api.request(createCommentRoute, {
          params,
          body: { body: `Earlier discussion ${start + index}` },
        }),
      ),
    );
  }
  await writer.api.request(updateTaskRoute, {
    params,
    body: { statusId: started.id },
  });
  await writer.api.request(createCommentRoute, {
    params,
    body: { body: "**Ready** for review." },
  });
  const progress = await reporter.request(createCommentRoute, {
    params,
    body: { body: "Agent progress excerpt", type: "agent_progress" },
  });

  const privateTitle = "Private roadmap discussion";
  await writer.api.request(createTaskRoute, {
    body: { projectId: privateTeam.id, title: privateTitle },
  });

  await signIn(page, reader.credentials);
  const nav = goToActivity(page);
  await expect(nav).toBeVisible();
  const firstPage = answered(page, "GET", activityPath);
  await nav.click();
  expect((await firstPage).status()).toBe(200);
  await expect(nav).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("heading", { name: "Activity", level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Today", level: 2 }),
  ).toBeVisible();
  const rows = entries(page);
  await expect(
    rows.filter({ hasText: /changed status from Todo to In Progress/ }),
  ).toHaveCount(1);
  await expect(rows.filter({ hasText: "Ready for review." })).toContainText(
    writer.user.displayName,
  );
  await expect(
    rows
      .filter({ hasText: "Agent progress excerpt" })
      .getByText("Agent", { exact: true }),
  ).toBeVisible();
  await expect(rows.filter({ hasText: privateTitle })).toHaveCount(0);

  await chooseActor(page, writer.user);
  await expect(page).toHaveURL(new RegExp(`actor=${writer.user.id}`));
  await expect(rows.filter({ hasText: "Agent progress excerpt" })).toHaveCount(
    0,
  );
  await expect(rows.first()).toContainText(writer.user.displayName);
  await chooseKind(page, "Status");
  await expect(page).toHaveURL(/kind=status/);
  await expect(nav).toHaveAttribute("aria-current", "page");
  await expect(rows).toHaveCount(1);
  const reloaded = answered(page, "GET", activityPath);
  await page.reload();
  expect((await reloaded).status()).toBe(200);
  await expect(page).toHaveURL(
    new RegExp(`actor=${writer.user.id}.*kind=status`),
  );
  await expect(rows).toHaveCount(1);
  await rows
    .first()
    .getByRole("link", { name: new RegExp(task.identifier) })
    .click();
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
  await expect(
    page.getByRole("heading", { name: title, level: 1 }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/kind=status/);
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page).toHaveURL("/activity");

  await chooseActor(page, agent);
  await chooseKind(page, "Created");
  await expect(
    page.getByText("No activity matches these filters"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(rows).toHaveCount(50);

  await rows
    .filter({ hasText: "Agent progress excerpt" })
    .getByRole("link", { name: "Open comment" })
    .click();
  await expect(page.locator(`#comment-${progress.id}`)).toBeFocused();
  await expect(page.locator(`#comment-${progress.id}`)).toBeInViewport();
  await page.goBack();
  await expect(rows).toHaveCount(50);

  const loadMore = page.getByRole("button", { name: "Load more" });
  await loadMore.focus();
  const nextPage = answered(page, "GET", activityPath);
  await page.keyboard.press("Enter");
  expect((await nextPage).status()).toBe(200);
  await expect(rows).toHaveCount(56);
  await expect
    .poll(async () => new Set(await rows.allTextContents()).size)
    .toBe(56);
  await expect(rows.nth(50).getByRole("link").first()).toBeFocused();
  const oldComment = rows.filter({ hasText: "Review the activity feed." });
  await expect(oldComment).toContainText(writer.user.displayName);
  await oldComment.getByRole("link", { name: "Open comment" }).click();
  await expect(page).toHaveURL(
    `/tasks/${task.identifier}#comment-${target.id}`,
  );
  await expect(page.locator(`#comment-${target.id}`)).toBeFocused();
  await expect(page.locator(`#comment-${target.id}`)).toBeInViewport();
  await writer.api.request(deleteCommentRoute, { params: { id: target.id } });
  await page.reload();
  await expect(
    page.getByRole("heading", { name: title, level: 1 }),
  ).toBeVisible();
  await expect(page.locator(`#comment-${target.id}`)).toHaveCount(0);

  await page.route(
    (url) => activityPath.test(url.pathname),
    (route) => route.fulfill({ status: 500, body: "Unavailable" }),
    { times: 1 },
  );
  await page.goto("/activity");
  const retry = page.getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  const retried = answered(page, "GET", activityPath);
  await retry.click();
  expect((await retried).status()).toBe(200);
  await expect(rows).toHaveCount(50);

  await page.route(
    (url) => activityPath.test(url.pathname) && url.searchParams.has("cursor"),
    (route) => route.fulfill({ status: 500, body: "Unavailable" }),
    { times: 1 },
  );
  await loadMore.click();
  await expect(retry).toBeVisible();
  await expect(rows).toHaveCount(50);
  const nextRetried = answered(page, "GET", activityPath);
  await retry.click();
  expect((await nextRetried).status()).toBe(200);
  await expect(rows).toHaveCount(55);
  const refreshed = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return activityPath.test(url.pathname) && !url.searchParams.has("cursor");
  });
  await page.getByRole("button", { name: "Refresh" }).click();
  expect((await refreshed).status()).toBe(200);
  await expect(rows).toHaveCount(50);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(goToActivity(page)).toBeVisible();
  await page.keyboard.press("Escape");

  const actor = page.getByRole("button", { name: /^Actor/ });
  await actor.focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: /^Kind/ })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Refresh" })).toBeFocused();
  const links = await rows.getByRole("link").all();
  for (const link of links) {
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(loadMore).toBeFocused();
});
