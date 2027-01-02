import { once } from "node:events";
import {
  archiveOutcomeRoute,
  createAgentRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  getOutcomeRoute,
  listOutcomesRoute,
  meRoute,
  type OutcomeState,
  setProjectMemberRoute,
  updateOutcomeRoute,
} from "@resolay/schema";
import { answered, returnToWindow, stopFollowingChanges } from "./api.ts";
import { test } from "./empty-workspace.ts";
import { confirmConversion } from "./input-method.ts";
import { uniqueSuffix } from "./instance.ts";
import {
  boxesOf,
  expectNoHorizontalScroll,
  resizeApp,
  showIn,
} from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, openWithoutChanges } from "./sign-in.ts";
import {
  expect,
  fetchFromItsOwnAddress,
  type Locator,
  type Page,
  type Route,
} from "./test.ts";

function requestGate() {
  const released = Promise.withResolvers<void>();
  let arrived = false;
  const hold = async () => {
    arrived = true;
    const limit = AbortSignal.timeout(9_000);
    await Promise.race([released.promise, once(limit, "abort")]);
    limit.throwIfAborted();
  };
  return {
    hold,
    pass: (route: Route) => hold().then(() => route.fallback()),
    release: released.resolve,
    reached: () => expect.poll(() => arrived).toBe(true),
  };
}

async function tabTo(page: Page, target: Locator) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await target.evaluate((element) => element === document.activeElement))
      return;
    await page.keyboard.press("Tab");
  }
  throw new Error("Could not reach the control with the keyboard");
}

async function projectMenus() {
  const { api, project: lead } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const second = await api.request(createProjectRoute, {
    body: { key: `A${suffix}`, name: `Harbor ${suffix}` },
  });
  const third = await api.request(createProjectRoute, {
    body: { key: `B${suffix}`, name: `Meadow ${suffix}` },
  });
  await api.request(createProjectRoute, {
    body: { key: `C${suffix}`, name: `Spare ${suffix}` },
  });
  const me = await api.request(meRoute);
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Garden ${suffix}`,
      leadTeamId: lead.id,
      teamIds: [lead.id, second.id],
      leadId: me.id,
    },
  });
  return { api, lead, second, third, me, outcome };
}

async function projectWithDates(
  startOn: string | null = null,
  targetOn: string | null = null,
) {
  const { api, project } = await workspace();
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Dates ${uniqueSuffix()}`,
      leadTeamId: project.id,
      startOn,
      targetOn,
    },
  });
  return { api, outcome };
}

async function holdPatch(page: Page) {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first = true;
  await page.route(
    (url) => /\/api\/v1\/outcomes\/[^/]+$/.test(url.pathname),
    async (route) => {
      if (first && route.request().method() === "PATCH") {
        first = false;
        arrived.resolve();
        await release.promise;
      }
      await route.fallback();
    },
  );
  return { arrived: arrived.promise, release: release.resolve };
}

function outcomePatches(page: Page, id: string) {
  const patches: unknown[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === `/api/v1/outcomes/${id}`
    )
      patches.push(request.postDataJSON());
  });
  return patches;
}

for (const openFirst of [true, false]) {
  test(`the create project dialog hides project results when it opens ${openFirst ? "before" : "after"} they load`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 640, height: 400 });
    const { api, project } = await workspace();
    const { name } = await api.request(createOutcomeRoute, {
      body: { name: `Garden ${uniqueSuffix()}`, leadTeamId: project.id },
    });
    const release = Promise.withResolvers<void>();
    if (openFirst) {
      await context.route(
        (url) => url.pathname === listOutcomesRoute.path,
        async (route) => {
          if (route.request().method() !== "GET") return route.fallback();
          const response = await fetchFromItsOwnAddress(route, context);
          await release.promise;
          await route.fulfill({ response });
        },
      );
    }
    const list = answered(page, "GET", /\/api\/v1\/outcomes$/);
    const row = page.getByRole("row").filter({ hasText: name });
    const dialog = page.getByRole("dialog", {
      name: "Create project",
      exact: true,
    });
    try {
      await openSignedIn(page, api, "/projects");
      if (openFirst) {
        await expect(
          page.getByRole("status").filter({ hasText: "Loading…" }),
        ).toBeVisible();
      } else {
        await expect(row).toBeVisible();
      }
      await page
        .getByRole("button", { name: "Create project", exact: true })
        .click();
      await expect(dialog).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Projects", exact: true }),
      ).toHaveCount(0);
    } finally {
      release.resolve();
    }
    expect((await list).status()).toBe(200);
    await expect(
      page.locator("tbody tr").filter({ hasText: name }),
    ).toBeAttached();
    await expect(dialog).toBeVisible();
    await expect(row).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(row.getByRole("link", { name, exact: true })).toBeVisible();
  });
}

test("Projects names an agent lead without its owner and links to the agent's page, and names a person without a link", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const me = await api.request(meRoute);
  const tag = uniqueSuffix();
  const leading = async (
    title: string,
    displayName: string,
    handle: string,
  ) => {
    const agent = await api.request(createAgentRoute, {
      body: { displayName, handle },
    });
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: agent.id },
      body: { role: "member" },
    });
    await api.request(createOutcomeRoute, {
      body: { name: title, leadTeamId: project.id, leadId: agent.id },
    });
    return agent;
  };
  const short = await leading(`Pier ${tag}`, "青葉", `aoba-${tag}`);
  const long = await leading(
    `Quay ${tag}`,
    `Beacon ${"Northharbor".repeat(7)}`,
    `beacon-${tag}`,
  );
  await api.request(createOutcomeRoute, {
    body: { name: `Reef ${tag}`, leadTeamId: project.id, leadId: me.id },
  });
  await openSignedIn(page, api, `/projects?q=${tag}`);
  await showIn(page, {
    viewport: { width: 1321, height: 979 },
    colorScheme: "dark",
  });
  const lead = (title: string) =>
    page
      .getByRole("row")
      .filter({ hasText: `${title} ${tag}` })
      .getByRole("cell")
      .nth(3);
  await expect(lead("Pier")).toHaveText("青青葉");
  await expect(lead("Quay")).toHaveText(`B${long.displayName}`);
  await expect(lead("Reef")).toHaveText(
    `${me.displayName.slice(0, 1)}${me.displayName}`,
  );
  await expect(lead("Reef").getByRole("link")).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  const longLink = lead("Quay").getByRole("link");
  const [main, table, shown] = await boxesOf(
    page.getByRole("main"),
    page.getByRole("table"),
    longLink,
  );
  for (const box of [table, shown])
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
      main.x + main.width,
    );

  await lead("Pier").getByRole("link", { name: "青葉", exact: true }).click();
  await expect(page).toHaveURL(`/agents?agent=${short.id}`);
  await expect(
    page.getByText(`@${short.handle} · Owner: ${me.displayName}`),
  ).toBeVisible();
  await page.goBack();
  await longLink.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/agents?agent=${long.id}`);
});

test("Projects keeps each word of a lead on one line in a narrower window", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const tag = uniqueSuffix();
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Check agent", handle: `check-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const person = await newReader(api, project, "山田 太郎");
  const long = await newReader(api, project, "Evergreenfield".repeat(5));
  for (const [title, leadId] of [
    ["Pier", agent.id],
    ["Reef", person.user.id],
  ] as const)
    await api.request(createOutcomeRoute, {
      body: { name: `${title} ${tag}`, leadTeamId: project.id, leadId },
    });
  const wide = await api.request(createOutcomeRoute, {
    body: {
      name: `Quay ${tag}`,
      leadTeamId: project.id,
      leadId: long.user.id,
    },
  });
  await api.request(archiveOutcomeRoute, { params: { id: wide.id } });
  await openSignedIn(page, api, "/projects");
  for (const [title, name] of [
    ["Pier", "Check agent"],
    ["Reef", "山田 太郎"],
  ] as const) {
    await page.goto(`/projects?q=${title} ${tag}`);
    const lead = page.getByRole("table").getByText(name, { exact: true });
    for (const width of [900, 768, 1280]) {
      await resizeApp(page, { width, height: 900 });
      await expect(lead).toBeVisible();
      expect(
        await lead.evaluate((element) => {
          const text = element.firstChild;
          if (!text) throw new Error("Expected the name of the lead");
          return [...(text.textContent ?? "").matchAll(/\S+/g)].map(
            ({ 0: word, index }) => {
              const range = document.createRange();
              range.setStart(text, index);
              range.setEnd(text, index + word.length);
              const tops = [...range.getClientRects()].map(({ top }) => top);
              return { word, lines: new Set(tops).size };
            },
          );
        }),
        `${name} at ${width} pixels`,
      ).toEqual(name.split(" ").map((word) => ({ word, lines: 1 })));
    }
  }
  await page.goto(`/projects?archived=true&q=Quay ${tag}`);
  await expect(
    page.getByRole("table").getByText(long.user.displayName),
  ).toBeVisible();
  for (const width of [900, 1280]) {
    await resizeApp(page, { width, height: 900 });
    const table = page.getByRole("table");
    const [room, shown] = await boxesOf(table.locator(".."), table);
    expect(shown.width, `the table at ${width} pixels`).toBeLessThanOrEqual(
      room.width,
    );
  }
});

test("create, filter, edit, remove a team with tasks, archive and restore", async ({
  page,
}) => {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const first = await api.request(createProjectRoute, {
    body: { key: `A${suffix}`, name: `Coast ${suffix}` },
  });
  const second = await api.request(createProjectRoute, {
    body: { key: `B${suffix}`, name: `Names Harbor ${suffix}` },
  });
  const onlyFirst = await api.request(createOutcomeRoute, {
    body: { name: `Coast only ${suffix}`, leadTeamId: first.id },
  });
  const reader = await newReader(api, first);
  await api.request(setProjectMemberRoute, {
    params: { key: second.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  await openSignedIn(page, reader.api, `/projects?team=${first.key}`);
  const excluded = page.getByRole("link", { name: onlyFirst.name });
  await expect(excluded).toBeVisible();
  await page.getByRole("button", { name: "Create project" }).first().click();
  const dialog = page.getByRole("dialog", {
    name: "Create project",
    exact: true,
  });
  await dialog.getByLabel("Name", { exact: true }).fill(`Shared ${suffix}`);
  await dialog.getByLabel("Lead team", { exact: true }).selectOption(first.id);
  await dialog
    .getByLabel(`${second.name} (${second.key})`, { exact: true })
    .check();
  const created = answered(page, "POST", /\/api\/v1\/outcomes$/);
  await dialog.getByRole("button", { name: "Create project" }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const outcome = await response.json();
  await expect(page).toHaveURL(`/project/${outcome.id}`);
  await expect(page.getByText("0% ", { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel("Project name")).toHaveValue(`Shared ${suffix}`);
  await page.goBack();
  await expect(page).toHaveURL(`/projects?team=${first.key}`);
  const row = page.getByRole("row").filter({ hasText: `Shared ${suffix}` });
  await expect(
    row.getByRole("progressbar", { name: `Shared ${suffix} progress` }),
  ).toHaveAttribute("value", "0");
  await expect(row).toContainText("0%");
  await row.getByRole("link", { name: `Shared ${suffix}` }).click();
  const patch = async (action: () => Promise<void>) => {
    const reply = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
    await action();
    expect((await reply).status()).toBe(200);
  };
  await patch(async () => {
    await page.getByLabel("Project name").fill(`Revised ${suffix}`);
    await page.getByLabel("Project name").press("Enter");
  });
  await patch(async () => {
    await page.getByRole("button", { name: "State: Backlog" }).click();
    await page.getByRole("menuitem", { name: "Planned" }).click();
  });
  await patch(async () => {
    await page
      .getByRole("button", { name: `Lead team: ${first.name}` })
      .click();
    await page
      .getByRole("menuitem", { name: `${second.name} (${second.key})` })
      .click();
  });
  await patch(async () => {
    await page
      .getByRole("button", { name: `Lead team: ${second.name}` })
      .click();
    await page
      .getByRole("menuitem", { name: `${first.name} (${first.key})` })
      .click();
  });
  await patch(async () => {
    await page.getByRole("button", { name: "Lead: No lead" }).click();
    await page.getByRole("menuitem", { name: reader.user.displayName }).click();
  });
  await patch(async () => {
    await page
      .getByRole("button", { name: "Start date: No start date" })
      .click();
    await page.getByLabel("Start date", { exact: true }).fill("2026-02-01");
    await page.getByLabel("Start date", { exact: true }).press("Enter");
  });
  await patch(async () => {
    await page
      .getByRole("button", { name: "Target date: No target date" })
      .click();
    await page.getByLabel("Target date", { exact: true }).fill("2026-03-01");
    await page.getByLabel("Target date", { exact: true }).press("Enter");
  });
  await patch(async () => {
    await page
      .getByRole("textbox", { name: "Description" })
      .fill("A shared goal");
    await page.getByRole("textbox", { name: "Description" }).blur();
  });
  await patch(() =>
    page.getByRole("button", { name: `Remove ${second.name}` }).click(),
  );
  await expect(
    page.getByRole("button", { name: `Remove ${second.name}` }),
  ).toHaveCount(0);
  await patch(async () => {
    await page.getByRole("button", { name: "Add team" }).click();
    await page
      .getByRole("menuitem", { name: `${second.name} (${second.key})` })
      .click();
  });
  await expect(
    page.getByRole("button", { name: `Remove ${second.name}` }),
  ).toBeVisible();
  await api.request(createTaskRoute, {
    body: {
      projectId: second.id,
      outcomeId: outcome.id,
      title: "A linked task",
    },
  });
  const linked = page.waitForResponse(
    (response) =>
      new URL(response.url()).searchParams.get("outcome") === outcome.id,
  );
  await returnToWindow(page);
  expect((await linked).status()).toBe(200);
  await expect(page.getByText("A linked task")).toBeVisible();
  await page.getByRole("button", { name: "Display options" }).click();
  await page.getByRole("menuitemradio", { name: "Board" }).click();
  await expect(page.getByRole("region", { name: "Board" })).toContainText(
    "A linked task",
  );
  await page.keyboard.press("Escape");
  const refusal = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page.getByRole("button", { name: `Remove ${second.name}` }).click();
  expect((await refusal).status()).toBe(409);
  await expect(page.getByRole("alert")).toContainText(
    "Move this team's 1 tasks out of the project first.",
  );
  await expect(
    page.getByRole("button", { name: `Remove ${second.name}` }),
  ).toBeVisible();
  await page.getByRole("link", { name: "View tasks" }).click();
  await expect(page).toHaveURL(new RegExp(`tasksTeam=${second.key}`));
  await expect(page.getByText("A linked task")).toBeVisible();
  await page.getByRole("link", { name: "Show all tasks" }).click();
  await expect(page.getByRole("link", { name: "Show all tasks" })).toHaveCount(
    0,
  );
  const archived = answered(page, "POST", /\/archive$/);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  expect((await archived).status()).toBe(200);
  const revised = page.getByRole("link", { name: `Revised ${suffix}` });
  const filter = async (action: () => Promise<unknown>) => {
    const reply = answered(page, "GET", /\/api\/v1\/outcomes$/);
    await action();
    expect((await reply).status()).toBe(200);
  };
  await filter(() => page.getByRole("link", { name: "All projects" }).click());
  await expect(excluded).toBeVisible();
  await expect(revised).toHaveCount(0);
  await filter(() => page.getByLabel("Show archived").check());
  await expect(revised).toBeVisible();
  await expect(excluded).toHaveCount(0);
  await revised.click();
  const restored = answered(page, "POST", /\/restore$/);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Restore" }).click();
  expect((await restored).status()).toBe(200);
  await filter(() => page.getByRole("link", { name: "All projects" }).click());
  await expect(revised).toBeVisible();
  await expect(excluded).toBeVisible();
  const team = page.getByLabel("Team", { exact: true });
  await filter(() => team.selectOption(second.key));
  await expect(page).toHaveURL(new RegExp(`team=${second.key}`));
  await expect(revised).toBeVisible();
  await expect(excluded).toHaveCount(0);
  await filter(() => team.selectOption(first.key));
  await expect(excluded).toBeVisible();
  const state = page.getByLabel("State", { exact: true });
  await filter(() => state.selectOption("planned"));
  await expect(revised).toBeVisible();
  await expect(excluded).toHaveCount(0);
  await filter(() => state.selectOption("backlog"));
  await expect(excluded).toBeVisible();
  await expect(revised).toHaveCount(0);
});

for (const entry of ["Workspace", "Team"] as const)
  test(`the ${entry} Projects link lists unfinished projects until another State is chosen`, async ({
    page,
  }) => {
    const { api } = await workspace();
    const tag = uniqueSuffix().toUpperCase();
    const team = await api.request(createProjectRoute, {
      body: { key: `U${tag}`, name: `Upland ${tag}` },
    });
    const add = async (
      name: string,
      state: OutcomeState,
      targetOn: string | null = null,
    ) => {
      const { id } = await api.request(createOutcomeRoute, {
        body: { name: `${name} ${tag}`, leadTeamId: team.id, state, targetOn },
      });
      return id;
    };
    await add("Backlog", "backlog");
    await add("Planned", "planned", "2027-03-01");
    await add("Active", "started", "2027-02-01");
    await add("Paused", "paused");
    await add("Completed", "completed", "2027-01-01");
    await add("Canceled", "canceled");
    for (const id of [
      await add("Old planned", "planned"),
      await add("Old completed", "completed"),
    ])
      await api.request(archiveOutcomeRoute, { params: { id } });
    const reader = await newReader(api, team);
    await openSignedIn(page, reader.api, `/teams/${team.key}`);
    const shows = (...names: string[]) =>
      expect(
        page.getByRole("row").getByRole("link", { name: new RegExp(tag) }),
      ).toHaveText(names.map((name) => `${name} ${tag}`));
    const state = page.getByLabel("State", { exact: true });
    const archived = page.getByLabel("Show archived");
    const search = page.getByLabel("Search", { exact: true });

    const path = entry === "Team" ? `/projects?team=${team.key}` : "/projects";
    await page
      .getByRole(entry === "Team" ? "main" : "navigation")
      .getByRole("link", { name: "Projects", exact: true })
      .and(page.locator(`[href="${path}"]`))
      .click();
    await expect(page).toHaveURL(path);
    await search.fill(tag);
    await shows("Paused", "Active", "Planned", "Backlog");
    await expect(state.locator("option:checked")).toHaveText("All unfinished");
    await page.getByLabel("Order", { exact: true }).selectOption("target");
    await shows("Active", "Planned", "Backlog", "Paused");

    await archived.check();
    await shows("Old planned");
    await state.selectOption("All states");
    await shows("Old completed", "Old planned");
    await page.reload();
    await expect(archived).toBeChecked();
    await expect(state.locator("option:checked")).toHaveText("All states");
    await shows("Old completed", "Old planned");
    await state.selectOption("Completed");
    await shows("Old completed");
    await page.reload();
    await expect(archived).toBeChecked();
    await shows("Old completed");
    await state.selectOption("All states");
    await archived.uncheck();
    const all = ["Completed", "Active", "Planned"];
    const undated = ["Backlog", "Canceled", "Paused"];
    await shows(...all, ...undated);
    await expect(page).toHaveURL(/[?&]state=all(&|$)/);
    await page.reload();
    await expect(state.locator("option:checked")).toHaveText("All states");
    await shows(...all, ...undated);

    for (const name of ["Completed", "Canceled"]) {
      await state.selectOption(name);
      await shows(name);
    }
    await page.goBack();
    await shows("Completed");
    await page.reload();
    await shows("Completed");
    await state.selectOption("All unfinished");
    await expect(page).not.toHaveURL(/[?&]state=/);
    await page.reload();
    await shows("Active", "Planned", "Backlog", "Paused");

    await search.fill(`Completed ${tag}`);
    await expect(
      page.getByText(`No unfinished projects match "Completed ${tag}".`),
    ).toBeVisible();
    await state.selectOption("All states");
    await shows("Completed");
    await search.fill(`Missing ${tag}`);
    await expect(
      page.getByText(`No projects match "Missing ${tag}".`),
    ).toBeVisible();
    await state.selectOption("All unfinished");
    await expect(
      page.getByText(`No unfinished projects match "Missing ${tag}".`),
    ).toBeVisible();
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(search).toHaveValue("");
    await expect(state.locator("option:checked")).toHaveText("All unfinished");
    await shows("Active", "Planned", "Backlog", "Paused");
  });

test("a team whose projects are all finished says that they are not shown", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `F${tag}`, name: `Fen ${tag}` },
  });
  const finished = await api.request(createOutcomeRoute, {
    body: { name: `Done ${tag}`, leadTeamId: team.id, state: "completed" },
  });
  const reader = await newReader(api, team);
  await openSignedIn(page, reader.api, `/projects?team=${team.key}`);
  await expect(page.getByText("No unfinished projects")).toBeVisible();
  await expect(
    page.getByText("Completed and canceled projects are not shown."),
  ).toBeVisible();
  await page.getByLabel("State", { exact: true }).selectOption("All states");
  await expect(page.getByRole("link", { name: finished.name })).toBeVisible();
});

test("keyboard choices in the project menus keep focus and block the menu while saving", async ({
  page,
}) => {
  const { api, lead, second, third, me, outcome } = await projectMenus();
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const cases = [
    {
      trigger: "State: Backlog",
      item: "Planned",
      after: "State: Planned",
    },
    {
      trigger: `Lead: ${me.displayName}`,
      item: "No lead",
      after: "Lead: No lead",
    },
    {
      trigger: `Lead team: ${lead.name}`,
      item: `${second.name} (${second.key})`,
      after: `Lead team: ${second.name}`,
    },
    {
      trigger: "Add team",
      item: `${third.name} (${third.key})`,
      after: "Add team",
    },
  ];
  for (const each of cases) {
    const held = await holdPatch(page);
    const saved = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
    const trigger = page.getByRole("button", {
      name: each.trigger,
      exact: true,
    });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await page
      .getByRole("menuitem", { name: each.item, exact: true })
      .press("Enter");
    await held.arrived;
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-busy", "true");
    await expect(trigger).toHaveAttribute("aria-disabled", "true");
    await expect(trigger).toHaveJSProperty("disabled", false);
    await expect(trigger).toHaveCSS("opacity", "0.5");
    for (const key of ["Enter", "Space", "ArrowDown"]) {
      await page.keyboard.press(key);
      await expect(page.getByRole("menu"), key).toHaveCount(0);
      await expect(trigger).toBeFocused();
    }
    await trigger.click({ force: true });
    await expect(page.getByRole("menu")).toHaveCount(0);
    held.release();
    expect((await saved).status()).toBe(200);
    const after = page.getByRole("button", { name: each.after, exact: true });
    await expect(after).toHaveAttribute("aria-busy", "false");
    await expect(after).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(after).toBeFocused();
  }
});

test("a refused project menu save shows the message and keeps focus", async ({
  page,
}) => {
  const { api, outcome } = await projectMenus();
  await page.route(
    (url) => /\/api\/v1\/outcomes\/[^/]+$/.test(url.pathname),
    (route) =>
      route.request().method() === "PATCH"
        ? route.fulfill({
            status: 403,
            contentType: "application/problem+json",
            json: {
              type: "urn:resolay:problem:forbidden",
              title: "Not allowed here",
              status: 403,
              detail: "This change was refused.",
            },
          })
        : route.fallback(),
  );
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const trigger = page.getByRole("button", { name: "State: Backlog" });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Planned" }).press("Enter");
  await expect(page.getByRole("alert")).toContainText(
    "This change was refused.",
  );
  await expect(trigger).toHaveAttribute("aria-busy", "false");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveJSProperty("disabled", false);
});

test("a second project save waits for the first one to finish", async ({
  page,
}) => {
  const { api, me, outcome } = await projectMenus();
  const patches: unknown[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === `/api/v1/outcomes/${outcome.id}`
    )
      patches.push(request.postDataJSON());
  });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const held = await holdPatch(page);
  const first = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  const state = page.getByRole("button", { name: "State: Backlog" });
  await state.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Planned" }).press("Enter");
  await held.arrived;
  const lead = page.getByRole("button", { name: `Lead: ${me.displayName}` });
  await expect(lead).toHaveAttribute("aria-disabled", "true");
  await lead.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  if (await menu.isVisible()) {
    await menu
      .getByRole("menuitem", { name: "No lead", exact: true })
      .press("Enter");
  }
  const startDate = page.getByRole("button", {
    name: "Start date: No start date",
  });
  await expect(startDate).toHaveAttribute("aria-disabled", "true");
  await expect(startDate).toHaveJSProperty("disabled", false);
  held.release();
  expect((await first).status()).toBe(200);
  const planned = page.getByRole("button", { name: "State: Planned" });
  await expect(planned).toHaveAttribute("aria-busy", "false");
  const next = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await planned.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "In Progress" }).press("Enter");
  expect((await next).status()).toBe(200);
  expect(patches).toEqual([{ state: "planned" }, { state: "started" }]);
});

test("choosing the value a project already has sends no PATCH", async ({
  page,
}) => {
  const { api, lead, me, outcome } = await projectMenus();
  const patches: unknown[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === `/api/v1/outcomes/${outcome.id}`
    )
      patches.push(request.postDataJSON());
  });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const choose = async (
    triggerName: string,
    itemName: string,
    focusedName = triggerName,
  ) => {
    const trigger = page.getByRole("button", {
      name: triggerName,
      exact: true,
    });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await page
      .getByRole("menuitem", { name: itemName, exact: true })
      .press("Enter");
    await expect(page.getByRole("menu")).toHaveCount(0);
    const focused = page.getByRole("button", {
      name: focusedName,
      exact: true,
    });
    await expect(focused).toBeFocused();
    await expect(focused).toHaveAttribute("aria-busy", "false");
  };
  await choose("State: Backlog", "Backlog");
  await choose(`Lead: ${me.displayName}`, me.displayName);
  await choose(`Lead team: ${lead.name}`, `${lead.name} (${lead.key})`);
  const changed = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await choose(`Lead: ${me.displayName}`, "No lead", "Lead: No lead");
  expect((await changed).status()).toBe(200);
  await choose("Lead: No lead", "No lead");
  const finished = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await choose("State: Backlog", "Planned", "State: Planned");
  expect((await finished).status()).toBe(200);
  expect(patches).toEqual([{ leadId: null }, { state: "planned" }]);
});

test("removing a team moves focus to the next remove button and then Add team", async ({
  page,
}) => {
  const { api, lead, second, third, outcome } = await projectMenus();
  await api.request(updateOutcomeRoute, {
    params: { id: outcome.id },
    body: { teamIds: [lead.id, second.id, third.id] },
  });
  const created = await api.request(getOutcomeRoute, {
    params: { id: outcome.id },
  });
  const removable = created.teams.filter((team) => team.id !== lead.id);
  const next = removable[1];
  if (!removable[0] || !next) throw new Error("Expected two removable teams");
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const firstSave = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page
    .getByRole("button", { name: `Remove ${removable[0].name}` })
    .click();
  expect((await firstSave).status()).toBe(200);
  const nextRemove = page.getByRole("button", {
    name: `Remove ${next.name}`,
  });
  await expect(nextRemove).toBeFocused();
  const secondSave = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await nextRemove.click();
  expect((await secondSave).status()).toBe(200);
  await expect(page.getByRole("button", { name: "Add team" })).toBeFocused();
});

test.describe("with the service worker blocked", () => {
  test.use({ serviceWorkers: "block" });

  test("removing a team with no team to add focuses the nearest working button", async ({
    page,
  }) => {
    const { api, lead, second, outcome } = await projectMenus();
    await page.route(
      (url) => url.pathname === "/api/v1/projects",
      (route) => route.fulfill({ json: { data: [lead], nextCursor: null } }),
    );
    await openSignedIn(page, api, `/project/${outcome.id}`);
    const save = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
    await page.getByRole("button", { name: `Remove ${second.name}` }).click();
    expect((await save).status()).toBe(200);
    await expect(page.getByRole("button", { name: "Add team" })).toBeDisabled();
    await expect(
      page.getByRole("button", {
        name: `Lead team: ${lead.name}`,
        exact: true,
      }),
    ).toBeFocused();
  });

  test("typing in the description after a removal is not interrupted and sends nothing", async ({
    page,
  }) => {
    const { api, lead, second, outcome } = await projectMenus();
    await openSignedIn(page, api, `/project/${outcome.id}`);
    await expect(
      page.getByRole("button", { name: "State: Backlog", exact: true }),
    ).toBeVisible();
    const patches: unknown[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "PATCH" &&
        new URL(request.url()).pathname === `/api/v1/outcomes/${outcome.id}`
      )
        patches.push(request.postDataJSON());
    });
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      (url) => url.pathname === "/api/v1/projects",
      async (route) => {
        held.resolve();
        await release.promise;
        await route.fallback();
      },
    );
    const save = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
    await page.getByRole("button", { name: `Remove ${second.name}` }).click();
    expect((await save).status()).toBe(200);
    await held.promise;
    await expect(
      page.getByRole("button", { name: "State: Backlog", exact: true }),
    ).toHaveAttribute("aria-busy", "false");
    await expect(
      page.getByRole("button", { name: `Remove ${second.name}` }),
    ).toHaveCount(0);
    const description = page.getByRole("textbox", { name: "Description" });
    await description.click();
    await page.keyboard.type("Unfinished description");
    await expect(description).toHaveText("Unfinished description");
    const teams = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === "GET" &&
        url.pathname === "/api/v1/projects"
      );
    });
    release.resolve();
    expect((await teams).status()).toBe(200);
    await expect(page.getByRole("button", { name: "Add team" })).toBeEnabled();
    await expect(description).toBeFocused();
    await expect(description).toHaveText("Unfinished description");
    expect(patches).toEqual([{ teamIds: [lead.id] }]);
  });

  const retry = "the menu during a title save";
  const pending = "Add team during a directory refresh";
  const controls = ["Add team", "the menu item", "Target date"];
  const emptyMenu = "the empty menu before Escape during a directory refresh";
  const transfer = "Add team before Target date takes and releases focus";
  const early = "Add team after Escape during a title save";
  const held = "the empty menu before Escape with both reads held";
  const tab = "Add team first reached by Tab during a title save";
  for (const focus of [
    ...controls,
    retry,
    pending,
    emptyMenu,
    transfer,
    early,
    held,
    tab,
  ]) {
    test(`another reader adds the last team while focus is on ${focus}`, async ({
      page,
      context,
      emptyInstance: { listenUrl },
    }) => {
      const { api, project: lead } = await workspace(listenUrl);
      const extra = await api.request(createProjectRoute, {
        body: { key: `L${uniqueSuffix().toUpperCase()}`, name: "Spare" },
      });
      const reader = await newReader(api, lead, undefined, listenUrl);
      const other = await newReader(api, lead, undefined, listenUrl);
      for (const { user } of [reader, other])
        await api.request(setProjectMemberRoute, {
          params: { key: extra.key, actorId: user.id },
          body: { role: "member" },
        });
      const project = await other.api.request(createOutcomeRoute, {
        body: {
          name: "Shared project",
          leadTeamId: lead.id,
          description: "Project details.\n\n".repeat(60),
        },
      });
      const url = new URL(`/project/${project.id}`, listenUrl).href;
      const writes: string[] = [];
      page.on("request", (request) => {
        if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method()))
          writes.push(request.url());
      });
      const add = page.getByRole("button", { name: "Add team" });
      const target = page.getByRole("button", { name: /^Target date:/ });
      const remove = page.getByRole("button", { name: `Remove ${extra.name}` });
      const path = new RegExp(`/outcomes/${project.id}$`);
      const position = () => page.evaluate(() => [scrollX, scrollY]);
      const addElsewhere = () =>
        other.api.request(updateOutcomeRoute, {
          params: { id: project.id },
          body: { teamIds: [lead.id, extra.id] },
        });
      const checkFocus = async (before: number[]) => {
        await expect(page.getByRole("menu")).toHaveCount(0);
        await expect(add).toBeDisabled();
        await expect(remove).toBeVisible();
        await expect(remove).toBeEnabled();
        if (focus === transfer)
          await expect(page.locator("body")).toBeFocused();
        else
          await expect(focus === "Target date" ? target : remove).toBeFocused();
        await expect(page).toHaveURL(url);
        expect(await position()).toEqual(before);
        await expectNoHorizontalScroll(page);
      };
      const saving = focus === retry || focus === early || focus === tab;
      const escaping = focus === emptyMenu || focus === held;
      if (saving || focus === pending || escaping || focus === transfer) {
        const changes = requestGate();
        const first = requestGate();
        const second = requestGate();
        try {
          await page.route(/\/events\?.*changesOnly=true/, changes.pass);
          await openSignedIn(page, reader.api, url);
          await expect(add).toBeEnabled();
          const before = await position();
          const moves = await page.evaluateHandle((id) => {
            const count = { value: 0 };
            document.addEventListener("focusin", ({ target }) => {
              if (target instanceof HTMLElement && target.dataset.remove === id)
                count.value++;
            });
            return count;
          }, extra.id);
          if (saving) {
            const patches = outcomePatches(page, project.id);
            let attempt = 0;
            await page.route(path, async (route) => {
              if (route.request().method() !== "PATCH") return route.fallback();
              if (++attempt === 1) return first.pass(route);
              const response = await fetchFromItsOwnAddress(route, context);
              await second.hold();
              await route.fulfill({ response });
            });
            await page.getByLabel("Project name").fill("Renamed");
            if (focus === tab) {
              await page.keyboard.press("Tab");
              await first.reached();
              await expect(add).toHaveAttribute("aria-busy", "true");
              await expect(add).not.toBeFocused();
              await tabTo(page, add);
            } else {
              await add.click();
              await first.reached();
              await expect(page.getByRole("menuitem")).toHaveCount(1);
              if (focus === early) {
                await expect(page.getByRole("menu")).toBeFocused();
                await page.keyboard.press("Escape");
              }
            }
            if (focus !== retry) {
              await expect(page.getByRole("menu")).toHaveCount(0);
              await expect(add).toBeFocused();
              await expect(add).toHaveJSProperty("disabled", false);
              await expect(add).toHaveAttribute("aria-busy", "true");
            }
            await addElsewhere();
            const conflict = answered(page, "PATCH", path);
            const read = answered(page, "GET", path);
            first.release();
            expect((await conflict).status()).toBe(412);
            expect((await read).status()).toBe(200);
            await second.reached();
            const chip = page.locator(`[data-remove="${extra.id}"]`);
            await expect(chip).toBeDisabled();
            expect(await moves.jsonValue()).toEqual({ value: 0 });
            const saved = answered(page, "PATCH", path);
            const fresh = answered(page, "GET", path);
            second.release();
            expect((await saved).status()).toBe(200);
            const response = await fresh;
            expect(response.status()).toBe(200);
            expect((await response.json()).name).toBe("Renamed");
            expect(patches).toEqual(Array(2).fill({ name: "Renamed" }));
            await expect(add).toHaveAttribute("aria-busy", "false");
          } else {
            await target.press("Tab");
            await expect(add).toBeFocused();
            if (escaping) {
              await page.keyboard.press("Enter");
              const item = page.getByRole("menuitem");
              await expect(item).toHaveCount(1);
              await expect(item).toHaveAccessibleName(
                `${extra.name} (${extra.key})`,
              );
              await expect(item).toBeFocused();
            }
            await addElsewhere();
            await page.route(
              (u) => u.pathname === "/api/v1/projects",
              first.pass,
            );
            await page.route((u) => path.test(u.pathname), second.pass);
            const now = await page.evaluate(() => Date.now());
            await page.clock.setFixedTime(now + 31_000);
            const teams = answered(page, "GET", /\/projects$/);
            const fresh = answered(page, "GET", path);
            await returnToWindow(page);
            await Promise.all([first.reached(), second.reached()]);
            if (escaping) {
              const chip = page.locator(`[data-remove="${extra.id}"]`);
              if (focus === emptyMenu) {
                second.release();
                const response = await fresh;
                expect(response.status()).toBe(200);
                expect((await response.json()).teams).toContainEqual(
                  expect.objectContaining({ id: extra.id }),
                );
                await expect(chip).toBeVisible();
              } else {
                await expect(chip).toHaveCount(0);
              }
              const trigger = page.locator('[aria-label="Add team"]');
              await expect(trigger).toBeDisabled();
              const menu = page.getByRole("menu");
              await expect(menu.getByRole("menuitem")).toHaveCount(0);
              await expect(menu).toBeFocused();
              await page.keyboard.press("Escape");
              await expect(menu).toHaveCount(0);
              await expect(page.locator("body")).toBeFocused();
              expect(await moves.jsonValue()).toEqual({ value: 0 });
            }
            await expect(add).toBeDisabled();
            if (focus === transfer) {
              await target.focus();
              await expect(target).toBeFocused();
              await target.blur();
              await expect(page.locator("body")).toBeFocused();
            }
            first.release();
            expect((await teams).status()).toBe(200);
            if (focus !== emptyMenu) {
              await expect(add).toBeEnabled();
              await expect(remove).toHaveCount(0);
              second.release();
              expect((await fresh).status()).toBe(200);
            }
          }
          await checkFocus(before);
          expect(await moves.jsonValue()).toEqual({
            value: focus === transfer ? 0 : 1,
          });
          expect(writes).toHaveLength(saving ? 2 : 0);
        } finally {
          first.release();
          second.release();
          changes.release();
        }
        return;
      }
      await openWithoutChanges(page, reader.api, url);
      await expect(add).toBeEnabled();
      await expect(remove).toHaveCount(0);
      await target.focus();
      await page.keyboard.press("Tab");
      await expect(add).toBeFocused();
      if (focus === "the menu item") {
        await page.keyboard.press("Enter");
        const item = page.getByRole("menuitem");
        await expect(item).toHaveCount(1);
        await expect(item).toHaveAccessibleName(`${extra.name} (${extra.key})`);
        await expect(item).toBeFocused();
      } else if (focus === "Target date") {
        await page.keyboard.press("Shift+Tab");
        await expect(target).toBeFocused();
      } else {
        await expect(page.getByText("No updates yet.")).toBeVisible();
        await expect(
          page.getByRole("textbox", { name: "Description" }),
        ).toContainText("Project details.");
        await page.evaluate(() => scrollTo(0, innerHeight));
        await expect(add).not.toBeInViewport();
        await expect(add).toBeFocused();
      }
      const before = await position();
      await addElsewhere();
      const fresh = answered(page, "GET", path);
      await returnToWindow(page);
      const response = await fresh;
      expect(response.status()).toBe(200);
      expect((await response.json()).teams).toContainEqual(
        expect.objectContaining({ id: extra.id }),
      );
      await checkFocus(before);
      expect(writes).toEqual([]);
    });
  }

  test("adding the last possible team focuses a working control", async ({
    page,
  }) => {
    const { api, project: lead } = await workspace();
    const suffix = uniqueSuffix().toUpperCase();
    const extra = await api.request(createProjectRoute, {
      body: { key: `L${suffix}`, name: `Last ${suffix}` },
    });
    const outcome = await api.request(createOutcomeRoute, {
      body: { name: `Last choice ${suffix}`, leadTeamId: lead.id },
    });
    await page.route(
      (url) => url.pathname === "/api/v1/projects",
      (route) =>
        route.fulfill({ json: { data: [lead, extra], nextCursor: null } }),
    );
    await openSignedIn(page, api, `/project/${outcome.id}`);
    await expect(page.getByLabel("Project name")).toHaveValue(outcome.name);
    const add = page.getByRole("button", { name: "Add team" });
    await expect(add).toBeEnabled();
    await add.focus();
    await page.keyboard.press("Enter");
    const save = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
    await page
      .getByRole("menuitem", {
        name: `${extra.name} (${extra.key})`,
        exact: true,
      })
      .press("Enter");
    expect((await save).status()).toBe(200);
    await expect(
      page.getByRole("button", { name: "State: Backlog", exact: true }),
    ).toHaveAttribute("aria-busy", "false");
    await expect(add).toBeDisabled();
    await expect(
      page.getByRole("button", { name: `Remove ${extra.name}` }),
    ).toBeFocused();
  });
});

test("a choice made while the title is held in saving is saved after it", async ({
  page,
}) => {
  const { api, outcome } = await projectMenus();
  const requests: { body: unknown; ifMatch: string | null }[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === `/api/v1/outcomes/${outcome.id}`
    )
      requests.push({
        body: request.postDataJSON(),
        ifMatch: request.headers()["if-match"] ?? null,
      });
  });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const name = page.getByLabel("Project name");
  const renamed = `Held ${uniqueSuffix()}`;
  await name.fill(renamed);
  const held = await holdPatch(page);
  await page.getByRole("button", { name: "State: Backlog" }).click();
  await held.arrived;
  await expect(page.getByRole("menu")).toBeVisible();
  const titleSave = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  const choiceSave = page.waitForResponse((response) => {
    if (response.request().method() !== "PATCH") return false;
    return response.request().postDataJSON()?.state === "planned";
  });
  await page
    .getByRole("menuitem", { name: "Planned", exact: true })
    .press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  held.release();
  expect((await titleSave).status()).toBe(200);
  expect((await choiceSave).status()).toBe(200);
  const state = page.getByRole("button", { name: "State: Planned" });
  await expect(state).toHaveAttribute("aria-busy", "false");
  await expect(name).toHaveValue(renamed);
  const stored = await api.request(getOutcomeRoute, {
    params: { id: outcome.id },
  });
  expect(stored).toMatchObject({ name: renamed, state: "planned" });
  expect(requests).toEqual([
    { body: { name: renamed }, ifMatch: `"${outcome.version}"` },
    { body: { state: "planned" }, ifMatch: `"${outcome.version + 1}"` },
  ]);
});

test("a failed title save still tries the queued choice once and shows its answer", async ({
  page,
}) => {
  const { api, outcome } = await projectMenus();
  const requests: unknown[] = [];
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) => new URL(url).pathname === `/api/v1/outcomes/${outcome.id}`,
    async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      const body = route.request().postDataJSON();
      requests.push(body);
      let detail = "Choice refused.";
      if (body.name) {
        detail = "Title refused.";
        arrived.resolve();
        await release.promise;
      }
      await route.fulfill({
        status: 403,
        contentType: "application/problem+json",
        json: {
          type: "urn:resolay:problem:forbidden",
          title: "Not allowed here",
          status: 403,
          detail,
        },
      });
    },
  );
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const name = page.getByLabel("Project name");
  const renamed = `Refused ${uniqueSuffix()}`;
  await name.fill(renamed);
  await page.getByRole("button", { name: "State: Backlog" }).click();
  await arrived.promise;
  await expect(page.getByRole("menu")).toBeVisible();
  await page
    .getByRole("menuitem", { name: "Planned", exact: true })
    .press("Enter");
  release.resolve();
  await expect(
    page.getByRole("alert").filter({ hasText: "Choice refused." }),
  ).toBeVisible();
  await expect(
    page.getByRole("alert").filter({ hasText: "Title refused." }),
  ).toBeVisible();
  expect(requests).toEqual([{ name: renamed }, { state: "planned" }]);
  await expect(
    page.getByRole("button", { name: "State: Backlog" }),
  ).toHaveAttribute("aria-busy", "false");
});

test("an open menu closes when another client archives the project", async ({
  page,
}) => {
  const { api, outcome } = await projectMenus();
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const trigger = page.getByRole("button", {
    name: "State: Backlog",
    exact: true,
  });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  const refreshed = answered(
    page,
    "GET",
    new RegExp(`/outcomes/${outcome.id}$`),
  );
  await api.request(archiveOutcomeRoute, { params: { id: outcome.id } });
  await returnToWindow(page);
  expect((await refreshed).status()).toBe(200);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(trigger).toBeDisabled();
});

test("archived and archiving projects keep their real disabled menu buttons", async ({
  page,
}) => {
  const { api, lead, me, outcome } = await projectMenus();
  await api.request(archiveOutcomeRoute, { params: { id: outcome.id } });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const names = [
    "State: Backlog",
    `Lead: ${me.displayName}`,
    `Lead team: ${lead.name}`,
    "Add team",
  ];
  for (const name of names)
    await expect(
      page.getByRole("button", { name, exact: true }),
    ).toBeDisabled();

  const other = await api.request(createOutcomeRoute, {
    body: {
      name: `Archive ${uniqueSuffix()}`,
      leadTeamId: lead.id,
      leadId: me.id,
    },
  });
  await openSignedIn(page, api, `/project/${other.id}`);
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) => /\/archive$/.test(url.pathname),
    async (route) => {
      arrived.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  const archived = answered(page, "POST", /\/archive$/);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await arrived.promise;
  for (const name of names)
    await expect(
      page.getByRole("button", { name, exact: true }),
    ).toBeDisabled();
  release.resolve();
  expect((await archived).status()).toBe(200);
});

test("project dates save once at the end of typing and clear with the button", async ({
  page,
}) => {
  const { api, outcome } = await projectWithDates();
  await page.clock.setFixedTime(new Date("2026-12-25T20:00:00Z"));
  const patches = outcomePatches(page, outcome.id);
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const start = page.getByRole("button", { name: /^Start date: / });
  const target = page.getByRole("button", { name: /^Target date: / });
  await expect(start).toHaveText("No start date");
  await expect(start).toHaveAttribute(
    "aria-label",
    "Start date: No start date",
  );
  const startInput = page.getByLabel("Start date", { exact: true });

  await start.focus();
  await page.keyboard.press("Enter");
  await expect(startInput).toBeFocused();
  await page.keyboard.type("02012026");
  await expect(startInput).toHaveValue("2026-02-01");
  expect(patches).toEqual([]);
  const held = await holdPatch(page);
  const saved = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page.keyboard.press("Enter");
  await held.arrived;
  await expect(start).toBeFocused();
  await expect(start).toHaveAttribute("aria-busy", "true");
  await expect(start).toHaveAttribute("aria-disabled", "true");
  await expect(start).toHaveJSProperty("disabled", false);
  await expect(target).toHaveAttribute("aria-busy", "true");
  await expect(target).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Enter");
  await expect(startInput).toHaveCount(0);
  await expect(start).toBeFocused();
  held.release();
  expect((await saved).status()).toBe(200);
  await expect(start).toHaveText("Feb 1");
  await expect(start).toHaveAttribute("aria-label", "Start date: Feb 1");
  await expect(start).toHaveAttribute("aria-busy", "false");
  expect(patches).toEqual([{ startOn: "2026-02-01" }]);

  await start.press("Enter");
  await expect(startInput).toBeFocused();
  await page.keyboard.type("12012026");
  await page.keyboard.press("Escape");
  await expect(start).toHaveText("Feb 1");
  await expect(start).toBeFocused();
  expect(patches).toEqual([{ startOn: "2026-02-01" }]);

  await start.press("Enter");
  await expect(startInput).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(startInput).toHaveValue("");
  await page.keyboard.press("Enter");
  await expect(start).toHaveText("Feb 1");
  await expect(start).toBeFocused();
  expect(patches).toEqual([{ startOn: "2026-02-01" }]);
  const kept = await api.request(getOutcomeRoute, {
    params: { id: outcome.id },
  });
  expect(kept.startOn).toBe("2026-02-01");

  const cleared = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page.getByRole("button", { name: "Clear start date" }).press("Enter");
  expect((await cleared).status()).toBe(200);
  await expect(start).toHaveText("No start date");
  await expect(start).toBeFocused();
  expect(patches).toEqual([{ startOn: "2026-02-01" }, { startOn: null }]);

  await expect(target).toBeEnabled();
  await target.focus();
  await page.keyboard.press("Enter");
  const targetInput = page.getByLabel("Target date", { exact: true });
  await expect(targetInput).toBeFocused();
  await page.keyboard.type("03012026");
  const targetSaved = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page.keyboard.press("Enter");
  expect((await targetSaved).status()).toBe(200);
  await expect(target).toHaveText("Mar 1");
  await expect(target).toHaveAttribute("aria-label", "Target date: Mar 1");
  await expect(target).toBeFocused();
  const stored = await api.request(getOutcomeRoute, {
    params: { id: outcome.id },
  });
  expect(stored).toMatchObject({ startOn: null, targetOn: "2026-03-01" });
  expect(patches).toEqual([
    { startOn: "2026-02-01" },
    { startOn: null },
    { targetOn: "2026-03-01" },
  ]);
  await expect(
    page.getByRole("button", { name: "Clear target date" }),
  ).toBeVisible();
});

test("a date being typed is saved when a project menu opens", async ({
  page,
}) => {
  const { api, outcome } = await projectWithDates();
  await page.clock.setFixedTime(new Date("2026-12-25T20:00:00Z"));
  const patches = outcomePatches(page, outcome.id);
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const start = page.getByRole("button", { name: /^Start date: / });
  await start.focus();
  await page.keyboard.press("Enter");
  const input = page.getByLabel("Start date", { exact: true });
  await expect(input).toBeFocused();
  await page.keyboard.type("02012026");
  const saved = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page.getByRole("button", { name: "State: Backlog" }).click();
  expect((await saved).status()).toBe(200);
  expect(patches).toEqual([{ startOn: "2026-02-01" }]);
  const stored = await api.request(getOutcomeRoute, {
    params: { id: outcome.id },
  });
  expect(stored).toMatchObject({ state: "backlog", startOn: "2026-02-01" });
  await page.keyboard.press("Escape");
  await expect(start).toHaveText("Feb 1");
});

test("clearing a date during another project save keeps both changes", async ({
  page,
}) => {
  const { api, outcome } = await projectWithDates("2026-02-01");
  await page.clock.setFixedTime(new Date("2026-12-25T20:00:00Z"));
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const held = await holdPatch(page);
  const stateSaved = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page.getByRole("button", { name: "State: Backlog" }).click();
  await page.getByRole("menuitem", { name: "Planned" }).click();
  await held.arrived;
  const clearSaved = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      response.request().postDataJSON()?.startOn === null,
  );
  await page.getByRole("button", { name: "Clear start date" }).click();
  held.release();
  expect((await stateSaved).status()).toBe(200);
  expect((await clearSaved).status()).toBe(200);
  const stored = await api.request(getOutcomeRoute, {
    params: { id: outcome.id },
  });
  expect(stored).toMatchObject({ state: "planned", startOn: null });
  await expect(
    page.getByRole("button", { name: /^Start date: No start date$/ }),
  ).toBeVisible();
});

test.describe("the project dates at 390 pixels by touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the dates save on tap and clear with the clear button", async ({
    page,
  }) => {
    const { api, outcome } = await projectWithDates();
    await page.clock.setFixedTime(new Date("2026-12-25T20:00:00Z"));
    const patches = outcomePatches(page, outcome.id);
    await openSignedIn(page, api, `/project/${outcome.id}`);
    await page.getByRole("button", { name: "Properties" }).tap();
    const start = page.getByRole("button", { name: /^Start date: / });
    await expect(start).toBeVisible();

    await start.tap();
    const startInput = page.getByLabel("Start date", { exact: true });
    await expect(startInput).toBeFocused();
    await startInput.fill("2026-02-01");
    const saved = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
    await page.getByRole("heading", { name: "Progress", exact: true }).tap();
    expect((await saved).status()).toBe(200);
    await expect(start).toHaveText("Feb 1");
    expect(patches).toEqual([{ startOn: "2026-02-01" }]);
    await expectNoHorizontalScroll(page);

    await start.tap();
    await expect(startInput).toBeFocused();
    await page.keyboard.press("Backspace");
    await expect(startInput).toHaveValue("");
    await page.getByRole("heading", { name: "Progress", exact: true }).tap();
    await expect(start).toHaveText("Feb 1");
    expect(patches).toEqual([{ startOn: "2026-02-01" }]);
    const kept = await api.request(getOutcomeRoute, {
      params: { id: outcome.id },
    });
    expect(kept.startOn).toBe("2026-02-01");

    const cleared = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
    await page.getByRole("button", { name: "Clear start date" }).tap();
    expect((await cleared).status()).toBe(200);
    await expect(start).toHaveText("No start date");
    expect(patches).toEqual([{ startOn: "2026-02-01" }, { startOn: null }]);

    const target = page.getByRole("button", { name: /^Target date: / });
    await target.tap();
    const targetInput = page.getByLabel("Target date", { exact: true });
    await targetInput.fill("2026-03-01");
    const targetSaved = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
    await page.getByRole("heading", { name: "Progress", exact: true }).tap();
    expect((await targetSaved).status()).toBe(200);
    await expect(target).toHaveText("Mar 1");
    await expectNoHorizontalScroll(page);
    expect(patches).toEqual([
      { startOn: "2026-02-01" },
      { startOn: null },
      { targetOn: "2026-03-01" },
    ]);
  });
});

test("a project date changed by another person during typing is not overwritten", async ({
  page,
}) => {
  const { api, outcome } = await projectWithDates();
  await page.clock.setFixedTime(new Date("2026-12-25T20:00:00Z"));
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const start = page.getByRole("button", { name: /^Start date: / });
  await start.focus();
  await page.keyboard.press("Enter");
  const input = page.getByLabel("Start date", { exact: true });
  await expect(input).toBeFocused();
  await page.keyboard.type("02012026");
  const name = `Moved ${uniqueSuffix()}`;
  await api.request(updateOutcomeRoute, {
    params: { id: outcome.id },
    body: { name, startOn: "2026-03-01" },
  });
  const read = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `/api/v1/outcomes/${outcome.id}`,
  );
  await returnToWindow(page);
  expect((await read).status()).toBe(200);
  await expect(page.getByLabel("Project name")).toHaveValue(name);
  const refused = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page.keyboard.press("Enter");
  expect((await refused).status()).toBe(412);
  await expect(page.getByRole("alert")).toContainText("The project changed");
  await expect(start).toHaveText(/Mar 1/);
  await expect(start).toBeFocused();
  const stored = await api.request(getOutcomeRoute, {
    params: { id: outcome.id },
  });
  expect(stored.startOn).toBe("2026-03-01");
});

test("a refused pair of project dates keeps the old date and shows why", async ({
  page,
}) => {
  const { api, outcome } = await projectWithDates("2026-02-01", "2026-03-01");
  await page.clock.setFixedTime(new Date("2026-12-25T20:00:00Z"));
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const target = page.getByRole("button", { name: /^Target date: / });
  const input = page.getByLabel("Target date", { exact: true });
  await target.focus();
  await page.keyboard.press("Enter");
  await expect(input).toBeFocused();
  await page.keyboard.type("01012026");
  const refused = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page.getByRole("heading", { name: "Progress", exact: true }).click();
  expect((await refused).status()).toBe(400);
  await expect(page.getByRole("alert")).toContainText(
    "The target date cannot precede the start date.",
  );
  await expect(target).toHaveText("Mar 1");
  await expect(target).toBeFocused();
  const stored = await api.request(getOutcomeRoute, {
    params: { id: outcome.id },
  });
  expect(stored.targetOn).toBe("2026-03-01");

  await target.press("Enter");
  await expect(input).toBeFocused();
  await page.keyboard.type("01012026");
  const refusedAgain = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  const allProjects = page.getByRole("link", { name: "All projects" });
  await allProjects.focus();
  expect((await refusedAgain).status()).toBe(400);
  await expect(page.getByRole("alert")).toContainText(
    "The target date cannot precede the start date.",
  );
  await expect(target).toHaveText("Mar 1");
  await expect(allProjects).toBeFocused();
});

test("archived and archiving projects disable the date buttons and hide their clear buttons", async ({
  page,
}) => {
  const { api, outcome } = await projectWithDates("2026-02-01", "2026-03-01");
  await api.request(archiveOutcomeRoute, { params: { id: outcome.id } });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const start = page.getByRole("button", { name: /^Start date: / });
  const target = page.getByRole("button", { name: /^Target date: / });
  const checkLocked = async () => {
    for (const button of [start, target]) {
      await expect(button).toBeDisabled();
      await expect(button).toHaveJSProperty("disabled", true);
    }
    for (const name of ["Clear start date", "Clear target date"])
      await expect(page.getByRole("button", { name })).toHaveCount(0);
  };
  await checkLocked();

  const restoreArrived = Promise.withResolvers<void>();
  const restoreRelease = Promise.withResolvers<void>();
  await page.route(
    (url) => /\/restore$/.test(url.pathname),
    async (route) => {
      restoreArrived.resolve();
      await restoreRelease.promise;
      await route.fallback();
    },
  );
  const restored = answered(page, "POST", /\/restore$/);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Restore" }).click();
  await restoreArrived.promise;
  await checkLocked();
  restoreRelease.resolve();
  expect((await restored).status()).toBe(200);
  await expect(start).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Clear start date" }),
  ).toBeVisible();

  const archiveArrived = Promise.withResolvers<void>();
  const archiveRelease = Promise.withResolvers<void>();
  await page.route(
    (url) => /\/archive$/.test(url.pathname),
    async (route) => {
      archiveArrived.resolve();
      await archiveRelease.promise;
      await route.fallback();
    },
  );
  const archived = answered(page, "POST", /\/archive$/);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await archiveArrived.promise;
  await checkLocked();
  archiveRelease.resolve();
  expect((await archived).status()).toBe(200);
});

test("the Enter that confirms a conversion neither saves the name of a project nor leaves the field", async ({
  page,
}) => {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `N${suffix}`, name: `Meadow ${suffix}` },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Before ${suffix}`, leadTeamId: team.id },
  });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const name = page.getByLabel("Project name");
  const saved: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") saved.push(request.postDataJSON());
  });
  await name.fill("計画");
  await confirmConversion(name);
  await expect(name).toBeFocused();
  await name.fill("計画の名前");
  const answer = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await name.press("Enter");
  expect((await answer).status()).toBe(200);
  await expect(name).not.toBeFocused();
  expect(saved).toEqual([expect.objectContaining({ name: "計画の名前" })]);
});

test("narrow navigation and creation work with a keyboard", async ({
  page,
}) => {
  const { api, project: team } = await workspace();
  const reader = await newReader(api, team);
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, reader.api, "/my-tasks/assigned");
  await tabTo(page, page.getByRole("button", { name: "Open navigation" }));
  await page.keyboard.press("Enter");
  await tabTo(
    page,
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Projects", exact: true }),
  );
  await page.keyboard.press("Enter");
  await tabTo(
    page,
    page.getByRole("button", { name: "Create project" }).first(),
  );
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "Create project" }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);
  const dialog = page.getByRole("dialog", {
    name: "Create project",
    exact: true,
  });
  await tabTo(page, dialog.getByLabel("Name", { exact: true }));
  const name = `Keyboard ${uniqueSuffix()}`;
  await page.keyboard.type(name);
  await tabTo(page, dialog.getByRole("button", { name: "Create project" }));
  const created = answered(page, "POST", /\/api\/v1\/outcomes$/);
  await page.keyboard.press("Enter");
  expect((await created).status()).toBe(201);
  await expect(page).toHaveURL(/\/project\//);
  await tabTo(page, page.getByRole("button", { name: "Properties" }));
  await page.keyboard.press("Enter");
  await tabTo(page, page.getByRole("button", { name: "State: Backlog" }));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Planned" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expectNoHorizontalScroll(page);
  await page.getByRole("link", { name: "All projects" }).click();
  const project = page.getByRole("listitem").filter({ hasText: name });
  await expect(project.getByRole("link", { name })).toBeVisible();
  await expect(
    project.getByRole("progressbar", { name: `${name} progress` }),
  ).toHaveAttribute("value", "0");
  await expect(project).toContainText("0%");
  await expectNoHorizontalScroll(page);
});

test("adding a team from an outdated page shows the conflict and keeps the team added elsewhere", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const first = await api.request(createProjectRoute, {
    body: { key: `C${suffix}`, name: `Coast ${suffix}` },
  });
  const second = await api.request(createProjectRoute, {
    body: { key: `D${suffix}`, name: `Harbor ${suffix}` },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Shared ${suffix}`, leadTeamId: project.id },
  });
  await stopFollowingChanges(page);
  const path = new RegExp(`/outcomes/${outcome.id}$`);
  const refreshing = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let firstRead = true;
  await page.context().route(path, async (route) => {
    if (route.request().method() === "GET") {
      if (!firstRead) {
        refreshing.resolve();
        await refresh.promise;
      }
      firstRead = false;
    }
    await route.fallback();
  });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  await expect(page.getByLabel("Project name")).toHaveValue(outcome.name);
  await api.request(updateOutcomeRoute, {
    params: { id: outcome.id },
    body: { teamIds: [project.id, first.id] },
  });
  const add = async (status: number) => {
    const reply = answered(page, "PATCH", path);
    await page.getByRole("button", { name: "Add team" }).click();
    await page
      .getByRole("menuitem", { name: `${second.name} (${second.key})` })
      .click();
    expect((await reply).status()).toBe(status);
  };
  const removal = (name: string) =>
    page.getByRole("button", { name: `Remove ${name}` });
  try {
    await returnToWindow(page);
    await refreshing.promise;
    await add(412);
  } finally {
    refresh.resolve();
  }
  await expect(page.getByRole("alert")).toContainText("The project changed");
  await expect(removal(first.name)).toBeVisible();
  await expect(removal(second.name)).toHaveCount(0);
  await add(200);
  await expect(removal(first.name)).toBeVisible();
  await expect(removal(second.name)).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("clean fields follow the server and conflicting drafts show the newer text with Properties collapsed", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: "Starting name",
      leadTeamId: project.id,
      description: "Starting description",
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await stopFollowingChanges(page);
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const name = page.getByLabel("Project name");
  const description = page.getByRole("textbox", { name: "Description" });
  await expect(description).toHaveText(outcome.description);
  const path = new RegExp(`/outcomes/${outcome.id}$`);
  const writes: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && path.test(request.url()))
      writes.push(request.postDataJSON());
  });
  const conflict = async (action: () => Promise<void>) => {
    const refused = answered(page, "PATCH", path);
    const refreshed = answered(page, "GET", path);
    await action();
    expect((await refused).status()).toBe(412);
    expect((await refreshed).status()).toBe(200);
    await expect(
      page.getByRole("button", { name: "Properties" }),
    ).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("alert")).toContainText("The newer version");
    await expectNoHorizontalScroll(page);
  };
  const keep = async () => {
    const result = answered(page, "PATCH", path);
    await page.getByRole("button", { name: "Keep my version" }).click();
    expect((await result).status()).toBe(200);
    await expect(page.getByRole("alert")).toHaveCount(0);
  };
  await name.fill("My name");
  await api.request(updateOutcomeRoute, {
    params: { id: outcome.id },
    body: { name: "Another **name**", description: "Another description" },
  });
  const fresh = answered(page, "GET", path);
  await returnToWindow(page);
  expect((await fresh).status()).toBe(200);
  await expect(description).toHaveText("Another description");
  await expect(name).toHaveValue("My name");
  await name.press("Tab");
  await expect(page.getByRole("alert")).toContainText("Another **name**");
  expect(writes).toHaveLength(0);
  await expect(name).toHaveValue("My name");
  await expect(description).toHaveText("Another description");
  await description.focus();
  await description.press("Tab");
  await name.focus();
  await name.press("Tab");
  await keep();
  await description.fill("My description");
  await api.request(updateOutcomeRoute, {
    params: { id: outcome.id },
    body: { name: "Latest name", description: "Latest description" },
  });
  await conflict(() => description.blur());
  await expect(name).toHaveValue("Latest name");
  await expect(description).toHaveText("My description");
  await name.focus();
  await name.press("Tab");
  await description.focus();
  await description.blur();
  await keep();
  expect(writes).toEqual([
    { name: "My name" },
    { description: "My description" },
    { description: "My description" },
  ]);
});

test("status changes refresh progress on the project, its board, its list and after opening a task", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Progress ${uniqueSuffix(8)}`,
      leadTeamId: project.id,
    },
  });
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      outcomeId: outcome.id,
      title: "Measure progress",
    },
  });
  await openSignedIn(page, reader.api, "/projects");
  const row = page.getByRole("row").filter({ hasText: outcome.name });
  await row.getByRole("link").click();
  const path = new RegExp(`/outcomes/${outcome.id}$`);
  const change = async (from: string, to: string) => {
    const reply = answered(
      page,
      "PATCH",
      new RegExp(`/tasks/${task.identifier}$`),
    );
    await page.getByRole("button", { name: `Status: ${from}` }).click();
    await page.getByRole("menuitem", { name: to, exact: true }).click();
    expect((await reply).status()).toBe(200);
  };
  const progress = page.getByRole("progressbar").first();
  await expect(
    page.getByRole("button", { name: "Status: Backlog" }),
  ).toBeVisible();
  const started = answered(page, "GET", path);
  await change("Backlog", "In Progress");
  expect((await started).status()).toBe(200);
  await expect(progress).toHaveAttribute("value", "25");
  await page.getByRole("button", { name: "Display options" }).click();
  await page.getByRole("menuitemradio", { name: "Board" }).click();
  await page.keyboard.press("Escape");
  const done = answered(page, "GET", path);
  await change("In Progress", "Done");
  expect((await done).status()).toBe(200);
  await expect(progress).toHaveAttribute("value", "100");
  const list = answered(page, "GET", /\/api\/v1\/outcomes$/);
  await page.getByRole("link", { name: "All projects" }).click();
  expect((await list).status()).toBe(200);
  await expect(row.getByRole("progressbar")).toHaveAttribute("value", "100");
  await row.getByRole("link").click();
  await page.getByRole("link", { name: /Measure progress/ }).click();
  await expect(
    page.getByRole("heading", { name: task.title, level: 1 }),
  ).toBeVisible();
  await change("Done", "Backlog");
  await expect(
    page.getByRole("button", { name: "Status: Backlog" }),
  ).toBeVisible();
  await page.goBack();
  await expect(progress).toHaveAttribute("value", "0");
});

test("a project description is saved when the focus moves to the formatting toolbar", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const { id } = await api.request(createOutcomeRoute, {
    body: { name: "Lay the path", leadTeamId: project.id },
  });
  await openSignedIn(page, api, `/project/${id}`);
  const description = page.getByRole("textbox", { name: "Description" });
  await description.fill("Sand and gravel");
  await description.press("ControlOrMeta+A");
  await expect(page.getByRole("button", { name: "Bold" })).toBeVisible();
  await description.press("Alt+F10");
  await expect
    .poll(
      async () =>
        (await api.request(getOutcomeRoute, { params: { id } })).description,
    )
    .toBe("Sand and gravel");
});
