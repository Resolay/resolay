import {
  archiveOutcomeRoute,
  type CreateTask,
  createCommentRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  type ProjectMember,
  problemCatalog,
  problemMediaType,
  problemType,
  removeProjectMemberRoute,
  resolveCommentRoute,
  setProjectMemberRoute,
  updateMeRoute,
  updateOutcomeRoute,
  updateTaskRoute,
} from "@resolay/schema";
import {
  answered,
  changeCheckAnswered,
  nextChangeCheck,
  returnToWindow,
  stopFollowingChanges,
  watchReads,
} from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function setUp() {
  const { api } = await workspace();
  const newTeam = (name: string) => {
    const suffix = uniqueSuffix().toUpperCase();
    return api.request(createProjectRoute, {
      body: {
        key: `O${suffix}`,
        name: `${name} ${suffix}`,
        visibility: "private",
      },
    });
  };
  const team = await newTeam("Workshop");
  const reader = await newReader(api, team);
  const newTask = async (title: string, fields: Partial<CreateTask> = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: team.id, title, ...fields },
      })
    ).task;
  return { api, newTeam, team, reader, newTask };
}

const taskUrl = (task: { identifier: string }) => `/tasks/${task.identifier}`;

test("a project keeps its keyboard focus when renamed and clears focus when removed", async ({
  page,
}) => {
  const { api, team, reader, newTask } = await setUp();
  const first = await api.request(createOutcomeRoute, {
    body: { leadTeamId: team.id, name: "Floor plan" },
  });
  const second = await api.request(createOutcomeRoute, {
    body: { leadTeamId: team.id, name: "Lighting plan" },
  });
  const task = await newTask("Choose paint", { outcomeId: first.id });
  const stored = () =>
    api.request(getTaskRoute, { params: { ref: task.id }, query: {} });
  await openSignedIn(page, reader.api, taskUrl(task));
  const picker = page.getByRole("button", { name: /^Project: / });
  const menu = page.getByRole("menu");
  const option = (name: string) =>
    menu.getByRole("menuitem", { name, exact: true });
  const list = (url: URL) =>
    url.pathname === "/api/v1/outcomes" &&
    url.searchParams.get("team") === team.key;
  const reads = watchReads(page, (request) => list(new URL(request.url())));
  const holdList = async () => {
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      list,
      async (route) => {
        requested.resolve();
        await release.promise;
        await route.continue();
      },
      { times: 1 },
    );
    return { requested: requested.promise, release: release.resolve };
  };

  const firstRead = await holdList();
  try {
    await picker.press("Enter");
    await firstRead.requested;
    await expect(option("No project")).toBeFocused();
    await expect(option(second.name)).toHaveCount(0);
  } finally {
    firstRead.release();
  }
  await expect(option(second.name)).toBeVisible();
  await expect(option("No project")).toBeFocused();
  await page.keyboard.press("l");
  await expect(option(second.name)).toBeFocused();

  const refresh = await holdList();
  const renamed = "Workshop lights";
  let focusedDuringRefresh: string | null | undefined;
  try {
    await api.request(updateOutcomeRoute, {
      params: { id: second.id },
      body: { name: renamed },
    });
    await returnToWindow(page);
    await refresh.requested;
    focusedDuringRefresh = await page.evaluate(
      () => document.activeElement?.textContent,
    );
    expect((await stored()).outcomeId).toBe(first.id);
  } finally {
    refresh.release();
  }
  await expect(option(renamed)).toBeVisible();
  const selected = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("Enter");
  expect((await selected).status()).toBe(200);
  expect((await stored()).outcomeId).toBe(second.id);
  expect(focusedDuringRefresh).toBe(second.name);

  const reopened = reads.next();
  await picker.press("Enter");
  await reads.settled(reopened);
  await expect(option(first.name)).toBeVisible();
  await page.keyboard.press("f");
  await expect(option(first.name)).toBeFocused();
  await page.route(
    list,
    (route) =>
      route.fulfill({
        status: 429,
        contentType: problemMediaType,
        json: {
          type: problemType("rate-limited"),
          ...problemCatalog["rate-limited"],
        },
      }),
    { times: 1 },
  );
  const refused = page.waitForResponse(
    (response) => list(new URL(response.url())) && response.status() === 429,
  );
  await returnToWindow(page);
  await reads.settled(refused);
  await expect(option(first.name)).toBeFocused();
  await api.request(archiveOutcomeRoute, { params: { id: first.id } });
  await returnToWindow(page);
  await expect(option(first.name)).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(menu).toBeFocused();
  expect((await stored()).outcomeId).toBe(second.id);
});

test("removing a focused teammate leaves the assignee in place", async ({
  page,
}) => {
  const { api, team, reader, newTask } = await setUp();
  const teammate = await newReader(api, team, "Temporary Teammate");
  const lead = await newReader(api, team, "Workshop Lead");
  const task = await newTask("Install the lights", {
    assigneeId: reader.user.id,
  });
  const reads = [
    `/api/v1/projects/${team.key}/members`,
    `/api/v1/tasks/${task.identifier}`,
  ].map((path) =>
    watchReads(page, (request) => new URL(request.url()).pathname === path),
  );
  const directoryAnswered = () =>
    page.waitForResponse(
      async (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === "/api/v1/actors" &&
        response.ok() &&
        (await response.json()).nextCursor === null,
    );
  await stopFollowingChanges(page);
  const initialDirectory = directoryAnswered();
  await openSignedIn(page, reader.api, taskUrl(task));
  const picker = page.getByRole("button", { name: /^Assignee: / });
  const menu = page.getByRole("menu");
  const option = menu.getByRole("menuitem", {
    name: teammate.user.displayName,
  });
  const refresh = async () => {
    const now = await page.evaluate(() => Date.now());
    await page.clock.setFixedTime(now + 31_000);
    const directory = directoryAnswered();
    const pending = reads.map((read) => read.settled(read.next()));
    await returnToWindow(page);
    await Promise.all([directory, ...pending]);
  };
  await picker.press("Enter");
  await expect(option).toBeVisible();
  await page.keyboard.press("t");
  await expect(option).toBeFocused();
  await Promise.all([initialDirectory, ...reads.map((read) => read.settled())]);

  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: teammate.user.id },
  });
  await refresh();
  await expect(option).toHaveCount(0);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await expect(menu).toBeFocused();
  expect(
    await api.request(getTaskRoute, { params: { ref: task.id }, query: {} }),
  ).toMatchObject({ assigneeId: reader.user.id });
  await page.keyboard.press("ArrowDown");
  await expect(
    menu.getByRole("menuitem", { name: "Unassigned" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(picker).toBeFocused();

  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: teammate.user.id },
    body: { role: "member" },
  });
  await refresh();
  await page.keyboard.press("Enter");
  await expect(option).toBeVisible();
  await page.keyboard.press("t");
  await expect(option).toBeFocused();
  const renamed = "Zinc Installer";
  await teammate.api.request(updateMeRoute, { body: { displayName: renamed } });
  await refresh();
  const renamedOption = menu.getByRole("menuitem", { name: renamed });
  await expect(renamedOption).toBeFocused();
  await page.keyboard.press("Escape");

  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { assigneeId: lead.user.id },
  });
  const leadMembership = { key: team.key, actorId: lead.user.id };
  await api.request(removeProjectMemberRoute, { params: leadMembership });
  await refresh();
  await expect(picker).toHaveAccessibleName(
    `Assignee: ${lead.user.displayName}`,
  );
  await picker.press("Enter");
  const search = menu.getByRole("searchbox", { name: "Filter people" });
  await search.focus();
  await api.request(setProjectMemberRoute, {
    params: leadMembership,
    body: { role: "member" },
  });
  await refresh();
  await expect(
    menu.getByRole("menuitem", { name: lead.user.displayName }),
  ).toBeVisible();
  await expect(search).toBeFocused();
  await search.fill("Zinc");
  await expect(renamedOption).toBeVisible();
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: teammate.user.id },
  });
  await refresh();
  await expect(renamedOption).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("Zinc");
});

test("a person's new name reaches a task that someone else has open", async ({
  page,
  context,
}) => {
  const { api, team, reader, newTask } = await setUp();
  const writer = await newReader(api, team, "Workshop Lead");
  const task = await newTask("Order new lamps", { assigneeId: writer.user.id });
  const comment = await writer.api.request(createCommentRoute, {
    params: { ref: task.id },
    body: { body: "Use warm bulbs." },
  });

  await installApiSession(page, reader.api);
  const list = await page.context().newPage();
  await list.goto(`/teams/${team.key}`);
  const row = list.locator(`a[data-row][href="${taskUrl(task)}"]`);
  await expect(row).toHaveAccessibleDescription(/Workshop Lead/);
  await page.bringToFront();
  const following = changeCheckAnswered(page);
  await page.goto(taskUrl(task));
  const card = page.locator(`#comment-${comment.id}`);
  await expect(card).toContainText("Workshop Lead");
  const assignee = page.getByRole("button", { name: /^Assignee: / });
  await expect(assignee).toHaveAccessibleName("Assignee: Workshop Lead");
  await following;

  const members = Promise.withResolvers<void>();
  await page.route(
    `**/api/v1/projects/${team.key}/members?*`,
    async (route) => {
      const response = await fetchFromItsOwnAddress(route, context);
      const body: { data: ProjectMember[] } = await response.json();
      if (body.data.some(({ actor }) => actor.displayName === "Lighting Lead"))
        await members.promise;
      await route.fulfill({ response, json: body });
    },
  );
  try {
    await writer.api.request(updateMeRoute, {
      body: { displayName: "Lighting Lead" },
    });
    await returnToWindow(page);
    await expect(card).toContainText("Lighting Lead", { timeout: 15_000 });
    await expect(assignee).toHaveAccessibleName("Assignee: Lighting Lead");
    await assignee.click();
    await expect(
      page.getByRole("menu").getByText("Lighting Lead", { exact: true }),
    ).toBeVisible();
  } finally {
    members.resolve();
  }
  await page.keyboard.press("Escape");
  await list.bringToFront();
  await expect(row).toHaveAccessibleDescription(/Lighting Lead/, {
    timeout: 15_000,
  });
});

test("an open task hides its parent after the parent moves out of reach", async ({
  page,
}) => {
  const { api, newTeam, reader, newTask } = await setUp();
  const from = await newTeam("Plans");
  const destination = await newTeam("Private plans");
  await api.request(setProjectMemberRoute, {
    params: { key: from.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const parent = await newTask("Plan the workshop", { projectId: from.id });
  const child = await newTask("Order tables", { parentId: parent.id });

  await page.clock.install();
  const following = changeCheckAnswered(page);
  await openSignedIn(page, reader.api, taskUrl(child));
  const parentLink = page.getByRole("link", { name: /Plan the workshop/ });
  await expect(parentLink).toBeVisible();
  await following;

  await api.request(updateTaskRoute, {
    params: { ref: parent.id },
    body: { projectId: destination.id },
  });
  await nextChangeCheck(page);

  await expect(
    page.getByText("A task you cannot see", { exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(parentLink).toHaveCount(0);
});

test("an OAuth refusal uses the sign-in colors for the system and the saved appearance", async ({
  page,
}) => {
  const colors = () =>
    page.locator("body").evaluate((body) => ({
      background: getComputedStyle(body).backgroundColor,
      foreground: getComputedStyle(body).color,
      scheme: getComputedStyle(document.documentElement).colorScheme,
    }));
  for (const { colorScheme, appearance } of [
    { colorScheme: "dark", appearance: null },
    { colorScheme: "light", appearance: "dark" },
  ] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto("/sign-in");
    await page.evaluate((choice) => {
      if (choice === null) localStorage.removeItem("resolay.appearance");
      else localStorage.setItem("resolay.appearance", choice);
    }, appearance);
    await page.reload();
    const expected = await colors();
    expect(expected.scheme).toBe("dark");

    const refused = await page.goto("/oauth/authorize");
    expect(refused?.status()).toBe(400);
    await expect(
      page.getByRole("heading", { name: "Connecting the app stopped" }),
    ).toBeVisible();
    expect(await colors()).toEqual(expected);
  }
});

test("a reply fits its placeholder and keeps mentions above the phone keyboard", async ({
  page,
}) => {
  const { api, team, reader, newTask } = await setUp();
  const writer = await newReader(api, team, "Workshop Lead");
  const task = await newTask("Order new lamps");
  const comment = await writer.api.request(createCommentRoute, {
    params: { ref: task.id },
    body: { body: "Use warm bulbs." },
  });
  await writer.api.request(resolveCommentRoute, { params: { id: comment.id } });

  await page.setViewportSize({ width: 320, height: 680 });
  await openSignedIn(page, reader.api, taskUrl(task));
  await page
    .locator("summary")
    .filter({ hasText: "Resolved by Workshop Lead" })
    .click();
  await page.getByRole("button", { name: "Reply to Workshop Lead" }).click();
  const reply = page.getByRole("textbox", { name: /Reply to Workshop Lead/ });
  await expect(reply).toBeFocused();
  const placeholder = reply.locator("[data-placeholder]");
  await expect(placeholder).toHaveAttribute(
    "data-placeholder",
    "Leave a reply (thread stays resolved)…",
  );
  const fits = await placeholder.evaluate((paragraph) => {
    const field = paragraph.closest('[role="textbox"]');
    if (!field) throw new Error("The placeholder has no field");
    const box = paragraph.getBoundingClientRect();
    const style = getComputedStyle(paragraph, "::before");
    const contentRight =
      field.getBoundingClientRect().right -
      parseFloat(getComputedStyle(field).paddingRight);
    return box.left + parseFloat(style.width) <= contentRight + 1;
  });

  await page.keyboard.type(`@${writer.user.handle}`);
  const mentions = page.getByRole("listbox", { name: "Mentions" });
  await expect(
    mentions.getByRole("option", { name: /Workshop Lead/ }),
  ).toBeVisible();
  await page.evaluate(() => {
    const viewport = window.visualViewport;
    if (!viewport) throw new Error("No visual viewport");
    Object.defineProperty(viewport, "height", {
      value: 320,
      configurable: true,
    });
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect
    .poll(() =>
      mentions.evaluate((list) => {
        const viewport = window.visualViewport;
        if (!viewport) throw new Error("No visual viewport");
        const { top, bottom } = list.getBoundingClientRect();
        return (
          top >= viewport.offsetTop &&
          bottom <= viewport.offsetTop + viewport.height
        );
      }),
    )
    .toBe(true);
  expect(fits).toBe(true);
});
