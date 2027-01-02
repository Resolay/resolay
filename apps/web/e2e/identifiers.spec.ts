import {
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  updateOutcomeRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, openWithoutChanges } from "./sign-in.ts";
import { expect, test } from "./test.ts";

function uniqueKey(prefix: string) {
  return `${prefix}${uniqueSuffix(6).toUpperCase()}`;
}

test("a project admin changes the key, and the old task and project URLs open under the new key", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = uniqueSuffix(6);
  const beforeKey = uniqueKey("B");
  const otherKey = uniqueKey("O");
  const afterKey = uniqueKey("A");
  const project = await api.request(createProjectRoute, {
    body: { key: beforeKey, name: `Billing ${tag}` },
  });
  await api.request(createProjectRoute, {
    body: { key: otherKey, name: `Other ${tag}` },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Send the invoices" },
  });
  expect(task.identifier).toBe(`${beforeKey}-1`);

  await openSignedIn(page, api, `/teams/${beforeKey}/settings`);
  const nameAndKey = page.getByRole("region", { name: "General" });
  await expect(nameAndKey).toContainText(
    "Changing the key changes the identifier of every task in this team",
  );
  await expect(nameAndKey).toContainText(
    "Old identifiers and links keep working.",
  );

  await nameAndKey.getByLabel("Key").fill(otherKey);
  await nameAndKey.getByRole("button", { name: "Save" }).click();
  await expect(
    nameAndKey.getByText("Another team uses this key or used it before."),
  ).toBeVisible();
  await expect(page).toHaveURL(`/teams/${beforeKey}/settings`);

  const renamed = `Invoicing ${tag}`;
  await nameAndKey.getByLabel("Name").fill(renamed);
  await nameAndKey.getByLabel("Key").fill(afterKey);
  await nameAndKey.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(`/teams/${afterKey}/settings`);
  await expect(
    page.getByRole("link", { name: `${afterKey} · ${renamed}` }),
  ).toBeVisible();
  await expect(nameAndKey.getByLabel("Key")).toHaveValue(afterKey);

  await page.goto(`/tasks/${beforeKey}-1`);
  await expect(page).toHaveURL(`/tasks/${afterKey}-1`);
  await expect(
    page.getByRole("heading", { name: "Send the invoices" }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(`/teams/${afterKey}/settings`);

  await page.goto(`/teams/${beforeKey}?view=board`);
  await expect(page).toHaveURL(`/teams/${afterKey}?view=board`);
  await expect(page.getByRole("link", { name: `${afterKey}-1` })).toContainText(
    "Send the invoices",
  );
  await page.goBack();
  await expect(page).toHaveURL(`/teams/${afterKey}/settings`);
});

test("a task moved to another project takes that project's next number, and its old URL opens it", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = uniqueSuffix(6);
  const fromKey = uniqueKey("F");
  const intoKey = uniqueKey("I");
  const sourceName = `Support ${tag}`;
  const targetName = `Platform ${tag}`;
  const source = await api.request(createProjectRoute, {
    body: { key: fromKey, name: sourceName },
  });
  const target = await api.request(createProjectRoute, {
    body: { key: intoKey, name: targetName },
  });
  await api.request(createTaskRoute, {
    body: { projectId: target.id, title: "Already in the target" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Rotate the certificates" },
  });
  expect(task.identifier).toBe(`${fromKey}-1`);

  await openSignedIn(page, api, `/tasks/${fromKey}-1`);
  await page.getByRole("button", { name: "Task actions" }).click();
  const actions = page.getByRole("menu", { name: "Task actions" });
  await expect(actions.getByRole("menuitem")).toHaveText([
    "Move to team…",
    "Find in comments",
    "Delegate to…",
    "Set parent…",
    "Add blocker…",
    "Add blocked task…",
    "Copy identifier",
    "Copy link",
    "Copy git branch name",
    "Archive task",
    "Add related task…",
    "Mark as duplicate of…",
  ]);
  await actions.getByRole("menuitem", { name: "Move to team…" }).click();
  const move = page.getByRole("dialog");
  await expect(move).toContainText(`${fromKey}-1 keeps opening it`);
  await expect(move.getByLabel("Team")).not.toContainText(
    `${sourceName} (${fromKey})`,
  );
  await move
    .getByLabel("Team")
    .selectOption({ label: `${targetName} (${intoKey})` });
  await move.getByRole("button", { name: "Move", exact: true }).click();

  await expect(page).toHaveURL(`/tasks/${intoKey}-2`);
  await expect(move).toBeHidden();
  const heading = page.getByRole("heading", {
    name: "Rotate the certificates",
  });
  await expect(heading).toBeVisible();
  const timeline = page.getByRole("region", { name: "Activity" });
  await expect(timeline).toContainText(
    `Ada Admin moved the task from ${fromKey}-1 to ${intoKey}-2`,
  );
  await expect(timeline).not.toContainText("deleted status");

  await page.goto(`/tasks/${fromKey}-1`);
  await expect(page).toHaveURL(`/tasks/${intoKey}-2`);
  await expect(heading).toBeVisible();
});

test("moving a task warns when it leaves its project", async ({ page }) => {
  const { api } = await workspace();
  const tag = uniqueSuffix(6);
  const source = await api.request(createProjectRoute, {
    body: { key: uniqueKey("S"), name: `Source ${tag}` },
  });
  const target = await api.request(createProjectRoute, {
    body: { key: uniqueKey("T"), name: `Target ${tag}` },
  });
  const participant = await api.request(createProjectRoute, {
    body: { key: uniqueKey("P"), name: `Shared ${tag}` },
  });
  const outcomeName = `Launch ${tag}`;
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: outcomeName,
      leadTeamId: source.id,
      teamIds: [participant.id],
    },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Prepare", outcomeId: outcome.id },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Move to team…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Team").selectOption(target.id);
  await expect(dialog).toContainText(`leaves the project ${outcomeName}`);
  await dialog.getByLabel("Team").selectOption(participant.id);
  await expect(dialog).not.toContainText(`leaves the project ${outcomeName}`);
  await dialog.getByLabel("Team").selectOption(target.id);
  await expect(dialog).toContainText(`leaves the project ${outcomeName}`);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  let writes = 0;
  page.on("request", (request) => {
    if (request.method() === "PATCH") writes++;
  });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Task actions" }),
  ).toBeFocused();
  expect(writes).toBe(0);
  const { task: unlinked } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Unlinked" },
  });
  await page.goto(`/tasks/${unlinked.identifier}`);
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Move to team…" }).click();
  await dialog.getByLabel("Team").selectOption(target.id);
  await expect(dialog).not.toContainText("The task leaves the project");
});

test("the move warning waits for the project to load", async ({ page }) => {
  const { api } = await workspace();
  const tag = uniqueSuffix(6);
  const source = await api.request(createProjectRoute, {
    body: { key: uniqueKey("W"), name: `Source ${tag}` },
  });
  const target = await api.request(createProjectRoute, {
    body: { key: uniqueKey("D"), name: `Destination ${tag}` },
  });
  const projectName = `Launch ${tag}`;
  const project = await api.request(createOutcomeRoute, {
    body: { name: projectName, leadTeamId: source.id },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Prepare", outcomeId: project.id },
  });
  const release = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  const matches = (url: URL) =>
    url.pathname === `/api/v1/outcomes/${project.id}`;
  await page.context().route(matches, async (route) => {
    requested.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await openSignedIn(page, api, `/tasks/${task.identifier}`);
    await requested.promise;
    await page.getByRole("button", { name: "Task actions" }).click();
    await page.getByRole("menuitem", { name: "Move to team…" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Team").selectOption(target.id);
    await expect(
      dialog.getByText(
        "The task may leave its project if the destination team does not participate.",
      ),
    ).toHaveCount(0);
    release.resolve();
    await expect(dialog.getByRole("status")).toHaveText(
      `The task leaves the project ${projectName}.`,
    );
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.context().unroute(matches);
    const refresh = Promise.withResolvers<void>();
    const refreshing = Promise.withResolvers<void>();
    await page.context().route(matches, async (route) => {
      refreshing.resolve();
      await refresh.promise;
      await route.continue();
    });
    try {
      await page.getByRole("button", { name: "Task actions" }).click();
      await page.getByRole("menuitem", { name: "Move to team…" }).click();
      await dialog.getByLabel("Team").selectOption(target.id);
      await refreshing.promise;
      await expect(dialog.getByRole("status")).toHaveText(
        `The task leaves the project ${projectName}.`,
      );
    } finally {
      refresh.resolve();
    }
  } finally {
    release.resolve();
  }
});

test("the move warning handles a project the person cannot read", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = uniqueSuffix(6);
  const source = await api.request(createProjectRoute, {
    body: {
      key: uniqueKey("R"),
      name: `Source ${tag}`,
      visibility: "private",
    },
  });
  const target = await api.request(createProjectRoute, {
    body: {
      key: uniqueKey("N"),
      name: `Destination ${tag}`,
      visibility: "public",
    },
  });
  const lead = await api.request(createProjectRoute, {
    body: { key: uniqueKey("L"), name: `Lead ${tag}`, visibility: "private" },
  });
  const reader = await newReader(api, source);
  const projectName = `Launch ${tag}`;
  const project = await api.request(createOutcomeRoute, {
    body: { name: projectName, leadTeamId: lead.id, teamIds: [source.id] },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Prepare", outcomeId: project.id },
  });
  await openWithoutChanges(page, reader.api, `/tasks/${task.identifier}`);
  await expect(
    page.getByRole("link", { name: projectName, exact: true }),
  ).toBeVisible();
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { outcomeId: null },
  });
  await api.request(updateOutcomeRoute, {
    params: { id: project.id },
    body: { teamIds: [lead.id] },
  });
  const denied = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/v1/outcomes/${project.id}`,
  );
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Move to team…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Team").selectOption(target.id);
  expect((await denied).status()).toBe(404);
  await expect(dialog.getByRole("status")).toHaveText(
    "The task may leave its project if the destination team does not participate.",
  );
});
