import {
  createAgentRoute,
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  createTemplateRoute,
  listStatusesRoute,
  listTasksRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { test } from "./empty-workspace.ts";
import { admin, serverUrl, uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { chooseFromChip, openChip, propertyChip } from "./property-chips.ts";
import { installApiSession } from "./sign-in.ts";
import { expect, type Page } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, serviceWorkers: "block", colorScheme: "light" });

async function setup(
  page: Page,
  visibility: "public" | "private" = "private",
  base = serverUrl,
) {
  const { api, project: first } = await workspace(base);
  const tag = uniqueSuffix();
  const key = `R${tag.toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: "Print studio", visibility },
  });
  const reader = await newReader(api, team, "Studio editor", base);
  const agent = await api.request(createAgentRoute, {
    body: { displayName: `Proofreader ${tag}`, handle: `proof-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key, actorId: agent.id },
    body: { role: "member" },
  });
  await installApiSession(page, reader.api);
  const dialog = page.getByRole("dialog", { name: "New task" });
  const compose = async (search = "") => {
    await page.goto(new URL(`/teams/${key}${search}`, base).href);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.keyboard.press("c");
    await expect(dialog).toBeVisible();
  };
  return {
    api,
    first,
    team,
    reader,
    agent,
    dialog,
    compose,
    owner: propertyChip(dialog, "Assignee"),
    delegate: dialog.getByRole("combobox", { name: "Delegate" }),
  };
}

async function holdRead(page: Page, matches: (url: URL) => boolean) {
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(matches, async (route) => {
    if (route.request().method() === "GET") {
      requested.resolve();
      await release.promise;
    }
    await route.fallback();
  });
  return { requested: requested.promise, release: release.resolve };
}

test("Create sends the draft label when the team labels cannot load", async ({
  page,
}) => {
  const { api, team, compose, dialog } = await setup(page);
  const label = await api.request(createLabelRoute, {
    body: { projectId: team.id, name: "Proofs", color: "#e5484d" },
  });
  await compose();
  await dialog.getByRole("textbox", { name: "Title" }).fill("Review the cover");
  const labels = dialog.getByRole("button", { name: /^Labels/ });
  await labels.click();
  await page.getByRole("menuitemcheckbox", { name: label.name }).click();
  await page.keyboard.press("Escape");
  await expect(labels).toContainText(label.name);
  await page.route(
    (url) =>
      url.pathname === "/api/v1/labels" &&
      url.searchParams.get("project") === team.key,
    (route) => route.fulfill({ status: 503 }),
  );
  await compose();
  await expect(dialog.getByRole("button", { name: "Retry" })).toBeVisible();
  const request = page.waitForRequest(
    (r) =>
      r.method() === "POST" && new URL(r.url()).pathname === "/api/v1/tasks",
  );
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  expect((await request).postDataJSON().labelIds).toEqual([label.id]);
});

test("delegation keeps the writer and agent through reload and Create more", async ({
  page,
}) => {
  const { compose, dialog, delegate, owner, agent, reader, team, api } =
    await setup(page);
  await api.request(createTemplateRoute, {
    body: {
      teamId: team.id,
      name: "Page check",
      title: "Check page numbers",
      description: "Review the print proof.",
    },
  });
  await compose();
  await expect(delegate).toBeVisible();
  await dialog.getByRole("button", { name: "Template", exact: true }).click();
  await page.getByRole("menuitem", { name: "Page check" }).click();
  await expect(delegate.locator("option:checked")).toHaveText("Delegate to…");
  await delegate.selectOption(agent.id);
  await expect(owner).toContainText(reader.user.displayName);
  const title = dialog.getByRole("textbox", { name: "Title" });
  await expect(title).toHaveValue("Check page numbers");
  await compose();
  await expect(delegate).toHaveValue(agent.id);
  await expect(title).toHaveValue("Check page numbers");
  await expect
    .soft(delegate.locator("option:checked"))
    .toHaveText(
      `Delegate: ${agent.displayName} · agent of ${admin.displayName}`,
    );
  await expect(
    dialog.getByRole("textbox", { name: "Description" }),
  ).toContainText("Review the print proof.");
  await dialog.getByRole("button", { name: "Create more" }).click();
  await expect(title).toHaveValue("");
  await expect(delegate).toHaveValue(agent.id);
  await expect(owner).toContainText(reader.user.displayName);
  const tasks = await reader.api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  expect(tasks).toMatchObject([
    { assigneeId: reader.user.id, delegateId: agent.id },
  ]);
});

test("a single agent holder starts a delegated task and warns about excluded tasks", async ({
  page,
}) => {
  const { compose, agent, delegate, owner, reader, dialog } = await setup(page);
  await compose(`?holder=${agent.id}&assignee=none`);
  await expect(owner).toContainText(reader.user.displayName);
  await expect(delegate).toHaveValue(agent.id);
  await expect(dialog.getByText(/will not appear/)).toBeVisible();
  await chooseFromChip(owner, "Unassigned");
  await expect(owner).toContainText("Unassigned");
  await expect(dialog.getByText(/will not appear/)).toHaveCount(0);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Delegate only");
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  const tasks = await reader.api.requestAll(listTasksRoute, {
    query: { delegate: agent.id },
  });
  expect(tasks).toMatchObject([{ assigneeId: null, delegateId: agent.id }]);
});

test("an assignee change clears the same delegate permanently", async ({
  page,
}) => {
  const { compose, delegate, agent, owner, reader } = await setup(page);
  await compose();
  await delegate.selectOption(agent.id);
  await chooseFromChip(owner, agent.displayName);
  await expect(delegate).toHaveValue("");
  await chooseFromChip(owner, reader.user.displayName);
  await expect(delegate).toHaveValue("");
});

test("a draft loses a former delegate in the fields, list warning and request", async ({
  page,
}) => {
  const { compose, delegate, agent, dialog, team, api, reader } =
    await setup(page);
  const filter = `?holder=${agent.id}`;
  const people = await holdRead(
    page,
    ({ pathname }) => pathname === "/api/v1/actors",
  );
  await compose(filter);
  await people.requested;
  await expect(delegate).toHaveValue(agent.id);
  people.release();
  await dialog
    .getByRole("textbox", { name: "Title" })
    .fill("Check the print run");
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
  });
  await compose(filter);
  await expect(delegate).toHaveValue("");
  await expect(dialog.getByText(/will not appear/)).toBeVisible();
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  expect(
    await reader.api.requestAll(listTasksRoute, {
      query: { project: team.key },
    }),
  ).toMatchObject([{ delegateId: null }]);
});

test("Create more carries the owner to another team and warns about the original list", async ({
  page,
}) => {
  const { compose, owner, reader, team, api, dialog } = await setup(page);
  const other = await api.request(createProjectRoute, {
    body: { key: `B${team.key}`, name: "Binding" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: other.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const people = await holdRead(
    page,
    ({ pathname }) => pathname === "/api/v1/actors",
  );
  await compose("?holder=me");
  await people.requested;
  await expect(owner).toContainText(reader.user.displayName);
  people.release();
  const title = dialog.getByRole("textbox", { name: "Title" });
  await title.fill("Prepare the proofs");
  await dialog.getByRole("button", { name: "Create more" }).click();
  await expect(title).toHaveValue("");
  const members = await holdRead(
    page,
    ({ pathname }) => pathname === `/api/v1/projects/${other.key}/members`,
  );
  await dialog.getByRole("combobox", { name: "Team" }).selectOption(other.id);
  await members.requested;
  await expect(owner).toContainText(reader.user.displayName);
  members.release();
  await expect(owner).toContainText(reader.user.displayName);
  await expect(dialog.getByText(/will not appear/)).toBeVisible();
});

test("a single person holder starts as assignee", async ({ page }) => {
  const { compose, reader, owner } = await setup(page);
  const people = await holdRead(
    page,
    ({ pathname }) => pathname === "/api/v1/actors",
  );
  await compose("?holder=me");
  await people.requested;
  await expect(owner).toContainText(reader.user.displayName);
  people.release();
});

for (const read of ["members", "task list"] as const)
  test(`a holder survives a held ${read} read`, async ({ page }) => {
    const { team, reader, owner, dialog } = await setup(page);
    const held = await holdRead(page, (url) =>
      read === "members"
        ? url.pathname === `/api/v1/projects/${team.key}/members`
        : url.pathname === "/api/v1/tasks" &&
          url.searchParams.get("project") === team.key,
    );
    await page.goto(`/teams/${team.key}?holder=me`);
    await held.requested;
    await expect(page.getByText("Loading…", { exact: true })).toBeVisible();
    await page.keyboard.press("c");
    await expect(dialog).toBeVisible();
    held.release();
    await expect(owner).toContainText(reader.user.displayName);
  });

for (const [action, name] of [
  ["submit", "Enter waits for the requested assignee"],
  ["choose", "a manual assignee stays when the directory arrives"],
  ["clear", "a cleared assignee stays unassigned when the directory arrives"],
] as const)
  test(name, async ({ page }) => {
    const { api, first, team, reader, compose, owner, dialog } = await setup(
      page,
      "public",
    );
    const outside = await newReader(api, first, "Outside editor");
    const people = await holdRead(
      page,
      ({ pathname }) => pathname === "/api/v1/actors",
    );
    await compose(`?holder=${outside.user.id}`);
    await people.requested;
    const title = dialog.getByRole("textbox", { name: "Title" });
    await title.fill("Index the proofs");
    if (action === "submit") {
      await expect(
        dialog.getByRole("button", { name: "Create task", exact: true }),
      ).toBeDisabled();
      await title.press("Enter");
      await expect(
        dialog.getByText(/Your task will be created when/),
      ).toBeVisible();
    } else {
      await chooseFromChip(
        owner,
        action === "choose" ? reader.user.displayName : "Unassigned",
      );
    }
    people.release();
    if (action !== "submit") {
      const menu = await openChip(owner);
      await expect(
        menu.getByText("Not in this team", { exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(owner).toContainText(
        action === "choose" ? reader.user.displayName : "Unassigned",
      );
      await dialog
        .getByRole("button", { name: "Create task", exact: true })
        .click();
    }
    await expect(dialog).toBeHidden();
    expect(
      await reader.api.requestAll(listTasksRoute, {
        query: { project: team.key },
      }),
    ).toMatchObject([
      {
        assigneeId:
          action === "submit"
            ? outside.user.id
            : action === "choose"
              ? reader.user.id
              : null,
      },
    ]);
  });

test("a queued create asks for review when the requested holder has left", async ({
  page,
}) => {
  const { api, team, agent, reader, dialog, delegate } = await setup(page);
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
  });
  const members = await holdRead(
    page,
    ({ pathname }) => pathname === `/api/v1/projects/${team.key}/members`,
  );
  await page.goto(`/teams/${team.key}?holder=${agent.id}`);
  await members.requested;
  await expect(page.getByText("Loading…", { exact: true })).toBeVisible();
  await page.keyboard.press("c");
  const title = dialog.getByRole("textbox", { name: "Title" });
  await title.fill("Check the binding");
  await title.press("Enter");
  await expect(
    dialog.getByText(/Your task will be created when/),
  ).toBeVisible();
  members.release();
  await expect(
    dialog.getByText(/requested holder is unavailable/i),
  ).toBeVisible();
  await expect(delegate).toHaveValue("");
  const tasks = () =>
    reader.api.requestAll(listTasksRoute, { query: { project: team.key } });
  expect(await tasks()).toHaveLength(0);
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  expect(await tasks()).toMatchObject([{ delegateId: null }]);
});

test("mention suggestions put word prefixes first", async ({ page }) => {
  const { compose, dialog, api, team } = await setup(page);
  await page.addInitScript(() =>
    Object.defineProperty(RegExp, "escape", { value: undefined }),
  );
  await newReader(api, team, "Amber Winter");
  await newReader(api, team, "North Terrace");
  await compose();
  await dialog.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.type("@ter");
  const menu = page.getByRole("listbox", { name: "Mentions" });
  await expect(menu.getByRole("option").first()).toContainText("North Terrace");
});

for (const mine of [false, true])
  test(`Recently finished leads with closed groups in ${mine ? "My tasks" : "a team"}`, async ({
    page,
  }) => {
    const { api, team, reader } = await setup(page);
    const { data: statuses } = await api.request(listStatusesRoute, {
      params: { key: team.key },
    });
    for (const title of ["Backlog", "Done"]) {
      const status = statuses.find((s) => s.name === title);
      if (!status) throw new Error(title);
      await api.request(createTaskRoute, {
        body: {
          projectId: team.id,
          title: `${title} sample`,
          assigneeId: reader.user.id,
          statusId: status.id,
        },
      });
    }
    await page.goto(mine ? "/my-tasks/assigned" : `/teams/${team.key}`);
    const rows = page.locator("main a[data-row]");
    await expect(rows.first()).toHaveText("Backlog sample");
    const order = async (name: string) => {
      await page.getByRole("button", { name: "Display options" }).click();
      await page
        .getByRole("group", { name: "Ordering" })
        .getByRole("menuitemradio", { name, exact: true })
        .click();
      await page.keyboard.press("Escape");
    };
    await order("Recently finished");
    await expect(rows).toHaveText(["Done sample", "Backlog sample"]);
    if (mine) {
      await page.getByRole("button", { name: "Display options" }).click();
      const completed = page.getByRole("group", { name: "Completed tasks" });
      await expect
        .soft(completed.getByRole("menuitemradio", { name: "All" }))
        .toBeChecked();
      await completed.getByRole("menuitemradio", { name: "None" }).click();
      await page.keyboard.press("Escape");
      await expect(rows).toHaveText(["Backlog sample"]);
    }
    await order("Priority");
  });

test("agent links open a persistent view of one agent", async ({
  page,
  emptyInstance,
}) => {
  const base = emptyInstance.listenUrl;
  const { api, team, agent } = await setup(page, "private", base);
  await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Review type sizes",
      assigneeId: agent.id,
    },
  });
  const other = await api.request(createAgentRoute, {
    body: {
      displayName: `Copy editor ${team.key}`,
      handle: `copy-${team.key.toLowerCase()}`,
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: other.id },
    body: { role: "member" },
  });
  await api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Read the index", assigneeId: other.id },
  });
  const held = await holdRead(
    page,
    (url) =>
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("waiting") === "true",
  );
  try {
    await page.goto(new URL("/agents", base).href);
    await held.requested;
    await expect(
      page.locator("main a[data-row]").filter({ hasText: "Read the index" }),
    ).toBeVisible();
    held.release();
    const otherLink = page.getByRole("link", {
      name: other.displayName,
      exact: true,
    });
    await expect(otherLink).toBeVisible();
    const link = page
      .getByRole("main")
      .getByRole("link", { name: agent.displayName });
    await expect(link).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(/agents\?agent=/);
    await page.reload();
    await expect(
      page.getByRole("heading", { level: 1, name: agent.displayName }),
    ).toBeVisible();
    await expect(page.locator("main a[data-row]")).toHaveText([
      "Review type sizes",
    ]);
    await expect(otherLink).toHaveCount(0);
    await page.getByRole("link", { name: "All agents" }).click();
    await expect(page).toHaveURL(/\/agents$/);
  } finally {
    held.release();
    await page.close();
  }
});

test("an unavailable agent has a way back", async ({ page }) => {
  const { reader } = await setup(page);
  await page.goto(`/agents?agent=${reader.user.id}`);
  await expect(page.getByText("Agent not found")).toBeVisible();
  await page.getByRole("link", { name: "All agents" }).click();
  await expect(page).toHaveURL(/\/agents$/);
});
