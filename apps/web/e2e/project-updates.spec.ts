import AxeBuilder from "@axe-core/playwright";
import {
  archiveOutcomeRoute,
  createAgentRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createProjectRoute,
  deleteOutcomeUpdateRoute,
  editOutcomeUpdateRoute,
  listOutcomeUpdatesRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import { agentApi, answered, returnToWindow } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, openWithoutChanges } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({
  ...unrecorded,
  serviceWorkers: "block",
  locale: "en-US",
  timezoneId: "UTC",
});

async function projectFixture() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const lead = await api.request(createProjectRoute, {
    body: { key: `U${suffix}`, name: `Lead ${suffix}` },
  });
  const second = await api.request(createProjectRoute, {
    body: { key: `S${suffix}`, name: `Support ${suffix}` },
  });
  const project = await api.request(createOutcomeRoute, {
    body: {
      name: `Review ${suffix}`,
      leadTeamId: lead.id,
      teamIds: [second.id],
    },
  });
  const params = { id: project.id };
  const add = (body: string) =>
    api.request(createOutcomeUpdateRoute, {
      params,
      body: { body, health: "onTrack" },
    });
  return {
    api,
    lead,
    second,
    project,
    params,
    add,
    path: `/project/${project.id}`,
  };
}

const updates = (page: Page) => page.getByRole("region", { name: "Updates" });
const writeButton = (page: Page) =>
  updates(page).getByRole("button", { name: "Write update" });
const editor = (dialog: Locator) =>
  dialog.getByRole("textbox", { name: "Update", exact: true });

async function activate(page: Page, target: Locator) {
  await moveFocusTo(page, "Tab", target);
  await page.keyboard.press("Enter");
}

async function openPastSidebar(
  ...[page, api, path]: Parameters<typeof openWithoutChanges>
) {
  await openWithoutChanges(page, api, path);
  await activate(
    page,
    page.getByRole("link", { name: "Skip to main content" }),
  );
}

async function actions(page: Page) {
  await activate(
    page,
    updates(page).getByRole("button", { name: "Update actions" }).first(),
  );
  return page.getByRole("menu");
}

async function openPost(page: Page) {
  await activate(page, writeButton(page));
  return page.getByRole("dialog", { name: "Write update" });
}

async function answerDiscard(
  page: Page,
  gesture: () => Promise<void>,
  message: string,
  answer: "accept" | "dismiss",
) {
  const nextDialog = page.waitForEvent("dialog");
  const dismissal = gesture();
  const question = await nextDialog;
  expect(question.message()).toBe(message);
  await question[answer]();
  await dismissal;
}

for (const width of [1280, 390]) {
  test(`post, edit and delete with the keyboard at ${width}px`, async ({
    page,
  }) => {
    const { api, lead, second, project, add, path } = await projectFixture();
    const reader = await newReader(api, lead);
    await api.request(setProjectMemberRoute, {
      params: { key: lead.key, actorId: reader.user.id },
      body: { role: "admin" },
    });
    await api.request(setProjectMemberRoute, {
      params: { key: second.key, actorId: reader.user.id },
      body: { role: "member" },
    });
    const prior = await add("Earlier **progress**");
    await page.setViewportSize({ width, height: 850 });
    await openWithoutChanges(page, reader.api, "/projects");
    const latestButton = page.getByRole("button", {
      name: new RegExp(`, latest update for ${project.name},`),
    });
    const shortDate = new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(prior.createdAt));
    const fullDate = new Intl.DateTimeFormat("en-US", {
      dateStyle: "full",
      timeZone: "UTC",
    }).format(new Date(prior.createdAt));
    await expect(latestButton).toHaveAccessibleName(
      `On track · ${shortDate}, latest update for ${project.name}, ${fullDate}`,
    );
    await expectNoHorizontalScroll(page);
    const skip = page.getByRole("link", { name: "Skip to main content" });
    await activate(page, skip);
    await activate(page, latestButton);
    await expect(page.getByText("Earlier progress")).toBeVisible();
    await activate(page, page.getByRole("link", { name: "Open updates" }));
    await expect(page).toHaveURL(`${path}#project-updates`);
    await expect(updates(page).getByText("Earlier progress")).toBeVisible();
    await expect(
      updates(page).getByRole("article").locator("strong").last(),
    ).toHaveText("progress");

    await activate(page, skip);
    let dialog = await openPost(page);
    await expect(dialog.getByLabel("Health")).toBeFocused();
    await expect(dialog.getByLabel("Health")).toHaveValue("onTrack");
    await page.keyboard.press("Escape");
    await expect(writeButton(page)).toBeFocused();
    dialog = await openPost(page);
    await page.keyboard.press("ArrowDown");
    await expect(dialog.getByLabel("Health")).toHaveValue("atRisk");
    await moveFocusTo(page, "Tab", editor(dialog));
    await page.keyboard.insertText("Waiting for test samples");
    await activate(page, dialog.getByRole("button", { name: "Post update" }));
    const posted = updates(page).getByRole("article", { name: "At risk" });
    await expect(posted).toContainText("Waiting for test samples");
    await expect(posted).toBeFocused();
    await expect(updates(page).getByRole("status")).toHaveText(
      "Update posted.",
    );
    const back = page.getByRole("link", { name: "All projects" });
    await activate(page, back);
    await expect(latestButton).toHaveAccessibleName(/^At risk · /);
    await expectNoHorizontalScroll(page);
    await activate(page, latestButton);
    await expect(page.getByText("Waiting for test samples")).toBeVisible();
    await activate(page, page.getByRole("link", { name: "Open updates" }));

    const menu = await actions(page);
    await expect(
      menu.getByRole("menuitem", { name: "Edit update" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    dialog = page.getByRole("dialog", { name: "Edit update" });
    await expect(dialog.getByLabel("Health")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await moveFocusTo(page, "Tab", editor(dialog));
    await page.keyboard.press("Control+a");
    await page.keyboard.insertText("Samples need a new supplier");
    await activate(page, dialog.getByRole("button", { name: "Save changes" }));
    await expect(
      updates(page).getByRole("article", { name: "Off track" }),
    ).toContainText("Samples need a new supplier");
    await expect(
      updates(page).getByText("Edited", { exact: true }),
    ).toBeVisible();
    await expect(updates(page).getByRole("status")).toHaveText("Update saved.");
    await activate(page, back);
    await expect(latestButton).toHaveAccessibleName(/^Off track · /);
    await activate(page, latestButton);
    await expect(page.getByText("Samples need a new supplier")).toBeVisible();
    await activate(page, page.getByRole("link", { name: "Open updates" }));

    for (const remaining of [1, 0]) {
      await actions(page);
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      dialog = page.getByRole("dialog", { name: "Delete this update?" });
      await expect(
        dialog.getByRole("button", { name: "Cancel" }),
      ).toBeFocused();
      await activate(
        page,
        dialog.getByRole("button", { name: "Delete update" }),
      );
      await expect(dialog).toBeHidden();
      await expect(updates(page).getByRole("article")).toHaveCount(remaining);
      await expect(
        remaining
          ? updates(page).getByRole("article", { name: "On track" })
          : updates(page).getByRole("heading", { name: "Updates" }),
      ).toBeFocused();
      await expect(updates(page).getByRole("status")).toHaveText(
        "Update deleted.",
      );
      if (remaining)
        await expect(updates(page).getByText("Earlier progress")).toBeVisible();
      else
        await expect(updates(page).getByText("No updates yet.")).toBeVisible();
      await activate(page, back);
      if (remaining) {
        await expect(latestButton).toHaveAccessibleName(/^On track · /);
        await activate(page, latestButton);
        await expect(page.getByText("Earlier progress")).toBeVisible();
        await activate(page, page.getByRole("link", { name: "Open updates" }));
      } else {
        await expect(latestButton).toHaveCount(0);
        await expect(
          page.getByRole("link", { name: project.name }),
        ).toBeVisible();
      }
      await expectNoHorizontalScroll(page);
    }
  });
}

for (const [width, focus] of [
  [1280, "preview"],
  [390, "preview"],
  [390, "trigger"],
  [1280, "search"],
] as const) {
  test(`last update removed with ${focus} focused at ${width}px`, async ({
    page,
  }) => {
    const { api, second, project, params, add } = await projectFixture();
    const reader = await newReader(api, second);
    const only = await add("Ready for review");
    if (width === 390) {
      for (const name of ["Planning", "Delivery"])
        await api.request(createOutcomeRoute, {
          body: { name, leadTeamId: second.id },
        });
    }
    await page.setViewportSize({ width, height: 600 });
    await openSignedIn(page, reader.api, "/projects");
    const link = page.getByRole("link", { name: project.name, exact: true });
    const trigger = page.getByRole("button", {
      name: new RegExp(`, latest update for ${project.name},`),
    });
    const preview = page.getByRole("dialog", {
      name: `Latest update for ${project.name}`,
    });
    const search = page.getByRole("searchbox", { name: "Search" });
    await expect(trigger).toBeVisible();
    await activate(
      page,
      page.getByRole("link", { name: "Skip to main content" }),
    );
    await activate(page, trigger);
    await expect(preview).toContainText(only.body);
    await moveFocusTo(
      page,
      "Tab",
      preview.getByRole("link", { name: "Open updates" }),
    );
    if (focus === "trigger") {
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
    } else if (focus === "search") {
      await search.click();
      await expect(search).toBeFocused();
      await expect(preview).toBeHidden();
    }
    const scroll = await page.evaluate(() => window.scrollY);
    if (width === 390) expect(scroll).toBeGreaterThan(0);
    const target = focus === "search" ? search : link;
    await api.request(deleteOutcomeUpdateRoute, {
      params: { ...params, updateId: only.id },
      headers: { "if-match": `"${only.version}"` },
    });
    await returnToWindow(page);
    await expect(trigger).toHaveCount(0);
    await expect(preview).toBeHidden();
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
    await expect(page).toHaveURL("/projects");
    expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
    await expectNoHorizontalScroll(page);

    await add("Ready to publish");
    await returnToWindow(page);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(preview).toBeHidden();
    await expect(target).toBeFocused();
    await expect(page).toHaveURL("/projects");
    expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
    await expectNoHorizontalScroll(page);
  });
}

test("retrying a post after the response is lost creates one update", async ({
  page,
}) => {
  const { api, params, path } = await projectFixture();
  await openPastSidebar(page, api, path);
  await expect(updates(page).getByText("No updates yet.")).toBeVisible();
  await page.route(
    `**/api/v1/outcomes/${params.id}/updates`,
    async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const result = await route.fetch();
      expect(result.status()).toBe(201);
      await route.abort("connectionreset");
    },
    { times: 1 },
  );
  const dialog = await openPost(page);
  await dialog.getByLabel("Health").selectOption("onTrack");
  await editor(dialog).fill("Bring the sample to review");
  const post = dialog.getByRole("button", { name: "Post update" });
  await post.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(editor(dialog)).toHaveText("Bring the sample to review");
  await expect(post).toBeEnabled();
  await post.click();
  await expect(dialog).toBeHidden();
  await expect(
    updates(page).getByText("Bring the sample to review"),
  ).toBeVisible();
  const { data } = await api.request(listOutcomeUpdatesRoute, { params });
  expect(data).toHaveLength(1);
});

test("a concurrent edit reloads the version and keeps the draft", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const { api, params, path, add } = await projectFixture();
  const first = await add("Initial findings");
  for (let index = 1; index < 20; index++) await add(`Follow-up ${index}`);
  await openWithoutChanges(page, api, path);
  await updates(page).getByRole("button", { name: "Earlier updates" }).click();
  await updates(page)
    .getByRole("article")
    .filter({ hasText: first.body })
    .getByRole("button", { name: "Update actions" })
    .click();
  await page
    .getByRole("menu")
    .getByRole("menuitem", { name: "Edit update" })
    .press("Enter");
  const dialog = page.getByRole("dialog", { name: "Edit update" });
  await editor(dialog).fill("Findings for the team");
  const otherSession = (await workspace()).api;
  await otherSession.request(editOutcomeUpdateRoute, {
    params: { ...params, updateId: first.id },
    headers: { "if-match": `"${first.version}"` },
    body: { body: "New findings from another session" },
  });
  await add("Most recent follow-up");
  const rejected = answered(page, "PATCH", new RegExp(`/updates/${first.id}$`));
  const renewed = answered(
    page,
    "GET",
    new RegExp(`/outcomes/${params.id}/updates$`),
  );
  const save = dialog.getByRole("button", { name: "Save changes" });
  await save.click();
  expect((await rejected).status()).toBe(412);
  expect((await renewed).status()).toBe(200);
  await expect(dialog.getByRole("alert")).toHaveText(
    "This update changed. Review it and try again.",
  );
  await expect(editor(dialog)).toHaveText("Findings for the team");
  await expect(save).toBeFocused();
  const current = dialog.getByText("Current update", { exact: true });
  await expect(current).toBeVisible();
  await current.click();
  await expect(
    dialog.getByText("New findings from another session"),
  ).toBeVisible();
  await save.press("Enter");
  await expect(dialog).toBeHidden();
  await updates(page).getByRole("button", { name: "Load more" }).click();
  await expect(updates(page).getByText("Findings for the team")).toBeVisible();
});

test("a pending post stays open and a failure keeps the draft visible", async ({
  page,
}) => {
  const { api, params, path } = await projectFixture();
  await openPastSidebar(page, api, path);
  await expect(updates(page).getByText("No updates yet.")).toBeVisible();
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(`**/api/v1/outcomes/${params.id}/updates`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    requested.resolve();
    await release.promise;
    await route.fulfill({
      status: 503,
      contentType: "application/problem+json",
      json: {
        type: "about:blank",
        title: "The update could not be saved.",
        status: 503,
      },
    });
  });
  const dialog = await openPost(page);
  await dialog.getByLabel("Health").selectOption("onTrack");
  await editor(dialog).fill("Review is scheduled");
  await dialog.getByRole("button", { name: "Post update" }).click();
  await requested.promise;
  try {
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(dialog).toBeVisible();
    const cancel = dialog.getByRole("button", { name: "Cancel" });
    await expect(cancel).toBeDisabled();
    await cancel.click({ force: true });
    await expect(dialog).toBeVisible();
  } finally {
    release.resolve();
  }
  await expect(dialog.getByRole("alert")).toHaveText(
    "The update could not be saved.",
  );
  await expect(editor(dialog)).toHaveText("Review is scheduled");
  await expect(dialog.getByLabel("Health")).toHaveValue("onTrack");
});

test("dismissing a changed draft asks before discarding it", async ({
  page,
}) => {
  const { api, path, add } = await projectFixture();
  await add("Initial findings");
  await openPastSidebar(page, api, path);
  const post = await openPost(page);
  const health = post.getByLabel("Health");
  await health.selectOption("atRisk");
  await answerDiscard(
    page,
    () => page.keyboard.press("Escape"),
    "Discard this update?",
    "dismiss",
  );
  await expect(health).toHaveValue("atRisk");
  await health.selectOption("onTrack");
  await editor(post).fill("Findings to share");
  await answerDiscard(
    page,
    () => page.mouse.click(5, 5),
    "Discard this update?",
    "accept",
  );
  await expect(post).toBeHidden();
  await expect(writeButton(page)).toBeFocused();

  const edit = page.getByRole("dialog", { name: "Edit update" });
  const editItem = { name: "Edit update" };
  await (await actions(page)).getByRole("menuitem", editItem).press("Enter");
  await expect(editor(edit)).toHaveText("Initial findings");
  await page.keyboard.press("Escape");
  await expect(edit).toBeHidden();
  await expect(
    updates(page).getByRole("button", { name: "Update actions" }),
  ).toBeFocused();

  await (await actions(page)).getByRole("menuitem", editItem).press("Enter");
  await editor(edit).fill("Revised findings");
  await answerDiscard(
    page,
    () => page.mouse.click(5, 5),
    "Discard changes?",
    "dismiss",
  );
  await expect(editor(edit)).toHaveText("Revised findings");
  await answerDiscard(
    page,
    () => edit.getByRole("button", { name: "Cancel" }).click(),
    "Discard changes?",
    "accept",
  );
  await expect(edit).toBeHidden();
  await expect(updates(page).getByText("Initial findings")).toBeVisible();

  await updates(page).getByRole("button", { name: "Update actions" }).click();
  await page.getByRole("menuitem", { name: "Delete update" }).click();
  const remove = page.getByRole("dialog", { name: "Delete this update?" });
  await remove.getByRole("button", { name: "Cancel" }).click();
  await expect(remove).toBeHidden();
});

test("a second-team member can post and only a lead-team manager can delete an agent's update", async ({
  page,
}) => {
  const { api, lead, second, params, path } = await projectFixture();
  const agent = await api.request(createAgentRoute, {
    body: { handle: `writer-${uniqueSuffix()}`, displayName: "Update writer" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: lead.key, actorId: agent.id },
    body: { role: "member" },
  });
  const writer = await agentApi(agent);
  await writer.request(createOutcomeUpdateRoute, {
    params,
    body: { body: "Samples have shipped", health: "onTrack" },
  });
  const reader = await newReader(api, second);
  await openWithoutChanges(page, reader.api, path);
  await expect(updates(page).getByText("Samples have shipped")).toBeVisible();
  await expect(updates(page).getByText("Update writer")).toBeVisible();
  await expect(writeButton(page)).toBeEnabled();
  const readerMenu = await actions(page);
  await expect(
    readerMenu.getByRole("menuitem", { name: "Copy as Markdown" }),
  ).toBeVisible();
  await expect(
    readerMenu.getByRole("menuitem", { name: "Edit update" }),
  ).toHaveCount(0);
  await expect(
    readerMenu.getByRole("menuitem", { name: "Delete update" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await api.request(setProjectMemberRoute, {
    params: { key: lead.key, actorId: reader.user.id },
    body: { role: "admin" },
  });
  await page.reload();
  const menu = await actions(page);
  await expect(menu.getByRole("menuitem", { name: "Edit update" })).toHaveCount(
    0,
  );
  await expect(
    menu.getByRole("menuitem", { name: "Delete update" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await api.request(archiveOutcomeRoute, { params });
  await returnToWindow(page);
  await expect(writeButton(page)).toHaveCount(0);
  const archivedMenu = await actions(page);
  await expect(
    archivedMenu.getByRole("menuitem", { name: "Copy as Markdown" }),
  ).toBeVisible();
  await expect(
    archivedMenu.getByRole("menuitem", { name: "Edit update" }),
  ).toHaveCount(0);
  await expect(
    archivedMenu.getByRole("menuitem", { name: "Delete update" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(updates(page).getByText("Samples have shipped")).toBeVisible();
});

test("everyone who can read an update can copy it as Markdown, including on an archived project", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { api, second, project, params, path } = await projectFixture();
  const body = "Shipped **v2** to canary.\n\n- Lag under 10ms";
  const posted = await api.request(createOutcomeUpdateRoute, {
    params,
    body: { body, health: "atRisk" },
  });
  const date = posted.createdAt.slice(0, 10);
  const expected = `## ${project.name} · At risk · ${date}\n\n${body}`;
  const reader = await newReader(api, second);
  await openWithoutChanges(page, reader.api, path);
  await expect(updates(page).getByText("Lag under 10ms")).toBeVisible();
  const menu = await actions(page);
  await menu.getByRole("menuitem", { name: "Copy as Markdown" }).click();
  await expect(updates(page).getByRole("status")).toHaveText(
    "Copied update as Markdown.",
  );
  expect(await page.evaluate<string>("navigator.clipboard.readText()")).toBe(
    expected,
  );

  await api.request(archiveOutcomeRoute, { params });
  await returnToWindow(page);
  await page.evaluate("navigator.clipboard.writeText('')");
  const archivedMenu = await actions(page);
  await archivedMenu
    .getByRole("menuitem", { name: "Copy as Markdown" })
    .click();
  expect(await page.evaluate<string>("navigator.clipboard.readText()")).toBe(
    expected,
  );
});

test("earlier updates page twenty at a time in newest-first order", async ({
  page,
}) => {
  const { api, path, add } = await projectFixture();
  for (let index = 1; index <= 25; index++)
    await add(`Project report ${index}`);
  await openPastSidebar(page, api, path);
  const rows = updates(page).getByRole("article");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Project report 25");
  await activate(
    page,
    updates(page).getByRole("button", { name: "Earlier updates" }),
  );
  await expect(rows).toHaveCount(20);
  await expect(rows.last()).toContainText("Project report 6");
  await activate(
    page,
    updates(page).getByRole("button", { name: "Load more" }),
  );
  await expect(rows).toHaveCount(25);
  await expect(rows.locator("p")).toHaveText(
    Array.from({ length: 25 }, (_, i) => `Project report ${25 - i}`),
  );
  await expect(
    updates(page).getByRole("button", { name: "Load more" }),
  ).toHaveCount(0);
});

test("a failed read offers a retry and an opened update stays readable offline", async ({
  page,
  context,
}) => {
  const { api, params, path, add } = await projectFixture();
  await add("Samples delivered");
  await page.route(
    (url) => url.pathname === `/api/v1/outcomes/${params.id}/updates`,
    (route) => route.fulfill({ status: 503 }),
    { times: 1 },
  );
  await openPastSidebar(page, api, path);
  const read = updates(page);
  await expect(read.getByText("Project updates could not load.")).toBeVisible();
  await expect(read.getByText("No updates yet.")).toHaveCount(0);
  await activate(page, read.getByRole("button", { name: "Try again" }));
  await expect(read.getByText("Samples delivered")).toBeVisible();
  await setWorkerOffline(context, true);
  await expect(read.getByText("Samples delivered")).toBeVisible();
  await expect(writeButton(page)).toHaveAttribute("aria-disabled", "true");
  await setWorkerOffline(context, false);
  await expect(read.getByText("Samples delivered")).toBeVisible();
});

test("updates and the write dialog pass accessibility checks", async ({
  page,
}) => {
  const { api, path, add } = await projectFixture();
  await add("Reviewed the samples");
  await openPastSidebar(page, api, path);
  await expect(updates(page).getByText("Reviewed the samples")).toBeVisible();
  const scan = async (selector: string) =>
    new AxeBuilder({ page })
      .setLegacyMode()
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .include(selector)
      .analyze();
  expect((await scan("#project-updates")).violations).toEqual([]);
  const dialog = await openPost(page);
  await expect(editor(dialog)).toBeVisible();
  expect((await scan('[role="dialog"]')).violations).toEqual([]);
});

test("returning to the window refreshes the list and clears updates after access is lost", async ({
  page,
}) => {
  const { api, second, params, project, path, add } = await projectFixture();
  const reader = await newReader(api, second);
  await openWithoutChanges(page, reader.api, "/projects");
  const latest = page.getByRole("button", {
    name: new RegExp(`, latest update for ${project.name},`),
  });
  await expect(page.getByRole("link", { name: project.name })).toBeVisible();
  await expect(latest).toHaveCount(0);
  await add("Decision ready");
  await returnToWindow(page);
  await expect(latest).toBeVisible();
  await latest.click();
  await expect(page.getByText("Decision ready")).toBeVisible();
  await page.getByRole("link", { name: "Open updates" }).click();
  await expect(page).toHaveURL(`${path}#project-updates`);
  await expect(updates(page).getByText("Decision ready")).toBeVisible();
  await add("Decision recorded");
  await returnToWindow(page);
  await expect(updates(page).getByText("Decision recorded")).toBeVisible();
  await api.request(removeProjectMemberRoute, {
    params: { key: second.key, actorId: reader.user.id },
  });
  const denied = answered(page, "GET", new RegExp(`/outcomes/${params.id}$`));
  await returnToWindow(page);
  expect((await denied).status()).toBe(404);
  await expect(updates(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
});
