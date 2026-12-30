import {
  createLabelGroupRoute,
  createLabelRoute,
  createTaskRoute,
  createTeamRoute,
  deleteLabelRoute,
  joinTeamRoute,
  listLabelsRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateStatusRoute,
} from "@resolay/schema";
import { changeCheckAnswered, nextChangeCheck } from "./api.ts";
import { serverUrl, uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

const color = "#5e6ad2";

async function newTeam() {
  const { api, project } = await workspace();
  const suffix = uniqueSuffix(8).toUpperCase();
  const owner = await newReader(api, project);
  const member = await newReader(api, project);
  const team = await owner.api.request(createTeamRoute, {
    body: {
      key: `N${suffix}`,
      name: `Quarry ${suffix}`,
      visibility: "private",
    },
  });
  const { key, id: projectId } = team;
  await owner.api.request(setProjectMemberRoute, {
    params: { key, actorId: member.user.id },
    body: { role: "member" },
  });
  const newLabel = (name: string) =>
    owner.api.request(createLabelRoute, { body: { name, color, projectId } });
  const statuses = async () =>
    (await owner.api.request(listStatusesRoute, { params: { key } })).data;
  const names = async () => {
    const query = { project: key };
    const labels = await owner.api.requestAll(listLabelsRoute, { query });
    return [...(await statuses()), ...labels].map(({ name }) => name);
  };
  return { api, owner, member, team, suffix, newLabel, statuses, names };
}

const nameOf = (page: Page, name: string) =>
  page.getByRole("button", { name: `Rename ${name}`, exact: true });
const fieldOf = (page: Page, name: string) =>
  page.getByRole("textbox", { name: `Name of ${name}`, exact: true });

function renamesFrom(page: Page): unknown[] {
  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") sent.push(request.postDataJSON());
  });
  return sent;
}

for (const [input, width] of [
  ["keyboard", 1280],
  ["mouse", 1280],
  ["keyboard", 390],
  ["mouse", 390],
] as const) {
  test(`at ${width} pixels a status and a label renamed with the ${input} show their new names on a task that another person has open`, async ({
    page,
    browser,
  }) => {
    const { owner, member, team, newLabel, statuses } = await newTeam();
    const todo = (await statuses()).find(({ name }) => name === "Todo");
    const label = await newLabel("Fragile");
    const { task } = await owner.api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        title: "Lift the slab",
        statusId: todo?.id,
        labelIds: [label.id],
      },
    });
    const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
    const other = await elsewhere.newPage();
    await other.clock.install();
    const following = changeCheckAnswered(other);
    await openSignedIn(other, member.api, `/tasks/${task.identifier}`);
    const property = (name: string) =>
      other.getByRole("button", { name, exact: true });
    await expect(property("Status: Todo")).toBeVisible();
    await expect(property("Labels: Fragile")).toBeVisible();
    await following;

    await page.setViewportSize({ width, height: 844 });
    await installApiSession(page, owner.api);
    for (const [section, heading, before, after] of [
      ["statuses", "Statuses", "Todo", "Up next"],
      ["labels", "Labels", "Fragile", "Handle with care"],
    ] as const) {
      await page.goto(`/teams/${team.key}/settings/${section}`);
      const field = fieldOf(page, before);
      if (input === "keyboard") {
        await nameOf(page, before).focus();
        await page.keyboard.press("Enter");
        await expect(field).toBeFocused();
        await page.keyboard.type(after);
        await expectNoHorizontalScroll(page);
        await page.keyboard.press("Enter");
        await expect(nameOf(page, after)).toBeFocused();
      } else {
        await nameOf(page, before).click();
        await field.fill(after);
        await page.getByRole("heading", { name: heading, level: 1 }).click();
        await expect(nameOf(page, after)).toBeVisible();
      }
      await expect(field).toHaveCount(0);
      await expectNoHorizontalScroll(page);
    }
    await nextChangeCheck(other);
    await expect(property("Status: Up next")).toBeVisible({ timeout: 15_000 });
    await expect(property("Labels: Handle with care")).toBeVisible();
    await elsewhere.close();
  });
}

test("a name in use is refused beside the field, which keeps the text, and Esc brings the old name back", async ({
  page,
}) => {
  const { api, owner, team, suffix, newLabel, names } = await newTeam();
  await newLabel("Fragile");
  await newLabel("Heavy");
  const everywhere = await api.request(createLabelRoute, {
    body: { name: `Shared ${suffix}`, color },
  });
  try {
    const before = await names();
    await installApiSession(page, owner.api);
    const sent = renamesFrom(page);
    for (const [section, name, taken] of [
      ["statuses", "Todo", "Done"],
      ["labels", "Fragile", "Heavy"],
      ["labels", "Fragile", everywhere.name],
    ] as const) {
      await page.goto(`/teams/${team.key}/settings/${section}`);
      const field = fieldOf(page, name);
      await nameOf(page, name).click();
      await field.fill(taken);
      await field.press("Enter");
      const refusal = page.getByRole("alert");
      await expect(refusal).toHaveText("Name already in use here");
      await expect(field).toHaveAccessibleDescription(
        "Name already in use here",
      );
      await expect(field).toBeFocused();
      const tries = sent.length;
      await field.press("Tab");
      await expect(field).not.toBeFocused();
      await expect(field).toHaveValue(taken);
      await expect(refusal).toBeVisible();
      expect(sent).toHaveLength(tries);
      await field.press("Escape");
      await expect(nameOf(page, name)).toBeFocused();
      await expect(refusal).toHaveCount(0);
    }
    expect(sent).toHaveLength(3);
    expect(await names()).toEqual(before);

    await page.goto(`/teams/${team.key}/settings/statuses`);
    await nameOf(page, "Todo").click();
    await fieldOf(page, "Todo").fill("Done");
    await fieldOf(page, "Todo").press("Enter");
    await expect(page.getByRole("alert")).toBeVisible();
    await fieldOf(page, "Todo").fill("Up next");
    await fieldOf(page, "Todo").press("Tab");
    await expect(nameOf(page, "Up next")).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    await api.request(deleteLabelRoute, { params: { id: everywhere.id } });
  }
});

test("a label may take the name of a label group", async ({ page }) => {
  const { owner, team, newLabel } = await newTeam();
  await owner.api.request(createLabelGroupRoute, {
    body: { name: "Weight", projectId: team.id },
  });
  await newLabel("Heavy");
  await openSignedIn(page, owner.api, `/teams/${team.key}/settings/labels`);
  await nameOf(page, "Heavy").click();
  await fieldOf(page, "Heavy").fill("Weight");
  await fieldOf(page, "Heavy").press("Enter");
  await expect(nameOf(page, "Weight")).toBeFocused();
});

test("a workspace label is plain text for a team owner and renamed by a workspace admin, and a name that a team label has is refused without changing that label", async ({
  page,
  browser,
}) => {
  const { api, owner, team, suffix, newLabel, names } = await newTeam();
  await newLabel(`Fragile ${suffix}`);
  const { id, name } = await api.request(createLabelRoute, {
    body: { name: `Shared ${suffix}`, color },
  });
  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  try {
    await openSignedIn(page, owner.api, `/teams/${team.key}/settings/labels`);
    await expect(nameOf(page, `Fragile ${suffix}`)).toBeVisible();
    await expect(page.getByText(name, { exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: new RegExp(name) }),
    ).toHaveCount(0);

    await api.request(joinTeamRoute, { params: { key: team.key } });
    const asAdmin = await elsewhere.newPage();
    await openSignedIn(asAdmin, api, `/teams/${team.key}/settings/labels`);
    await nameOf(asAdmin, name).click();
    const field = fieldOf(asAdmin, name);
    await field.fill(`Fragile ${suffix}`);
    await field.press("Enter");
    await expect(asAdmin.getByRole("alert")).toHaveText(
      "A team already uses this label name.",
    );
    await expect(field).toHaveAccessibleDescription(
      "A team already uses this label name.",
    );
    expect(await names()).toEqual(
      expect.arrayContaining([name, `Fragile ${suffix}`]),
    );
    await field.fill(`Common ${suffix}`);
    await field.press("Enter");
    await expect(nameOf(asAdmin, `Common ${suffix}`)).toBeFocused();
  } finally {
    await elsewhere.close();
    await api.request(deleteLabelRoute, { params: { id } });
  }
});

test("Esc, an empty name and an unchanged name keep the old name and send nothing", async ({
  page,
}) => {
  const { owner, team } = await newTeam();
  await openSignedIn(page, owner.api, `/teams/${team.key}/settings/statuses`);
  const sent = renamesFrom(page);
  for (const [text, key] of [
    ["Up next", "Escape"],
    ["  ", "Enter"],
    ["Todo ", "Enter"],
  ] as const) {
    await nameOf(page, "Todo").press("Enter");
    await fieldOf(page, "Todo").fill(text);
    await page.keyboard.press(key);
    await expect(nameOf(page, "Todo")).toBeFocused();
  }
  await page.reload();
  await expect(nameOf(page, "Todo")).toBeVisible();
  expect(sent).toEqual([]);
});

test("a member who does not manage the team finds no name to change", async ({
  page,
}) => {
  const { member, team } = await newTeam();
  await openSignedIn(page, member.api, `/teams/${team.key}/settings/statuses`);
  await expect(page.getByRole("alert")).toHaveText(
    "Only team owners and workspace admins manage this team's settings.",
  );
  await expect(page.getByRole("button", { name: /^Rename / })).toHaveCount(0);
});

test("at 768 pixels a long group name leaves room for the name of its label, also while it is edited", async ({
  page,
}) => {
  const { owner, team } = await newTeam();
  const projectId = team.id;
  const group = await owner.api.request(createLabelGroupRoute, {
    body: { name: "G".repeat(50), projectId },
  });
  const name = "L".repeat(50);
  await owner.api.request(createLabelRoute, {
    body: { name, color, projectId, groupId: group.id },
  });
  await page.setViewportSize({ width: 768, height: 844 });
  await openSignedIn(page, owner.api, `/teams/${team.key}/settings/labels`);
  const row = page.getByRole("listitem").filter({ hasText: group.name });
  const remove = page.getByRole("button", { name: `Delete label ${name}` });
  const fits = async (shown: typeof row) => {
    const [field, button, bounds] = await boxesOf(shown, remove, row);
    expect(field.width).toBeGreaterThanOrEqual(160);
    expect(button.x + button.width).toBeLessThanOrEqual(
      bounds.x + bounds.width,
    );
  };
  await expect(nameOf(page, name)).toBeVisible();
  await fits(nameOf(page, name));
  await nameOf(page, name).click();
  await expect(fieldOf(page, name)).toBeFocused();
  await fits(fieldOf(page, name));
});

for (const typed of [false, true]) {
  test(`a field opened before someone else renamed the status and left with ${typed ? "the old name typed again" : "nothing typed"} keeps their name`, async ({
    page,
  }) => {
    const { owner, team, statuses, names } = await newTeam();
    const todo = (await statuses()).find(({ name }) => name === "Todo");
    if (!todo) throw new Error("A team starts with Todo");
    await openSignedIn(page, owner.api, `/teams/${team.key}/settings/statuses`);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/v1/statuses/*", async (route) => {
      await held;
      await route.fallback();
    });
    const sent = renamesFrom(page);
    await page.getByRole("button", { name: "Move Canceled up" }).click();
    await nameOf(page, "Todo").click();
    if (typed) {
      await fieldOf(page, "Todo").fill("Up next");
      await fieldOf(page, "Todo").fill("Todo");
    }
    await owner.api.request(updateStatusRoute, {
      params: { id: todo.id },
      body: { name: "Later" },
    });
    release();
    await expect(fieldOf(page, "Later")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(nameOf(page, "Later")).toBeVisible();
    await page.reload();
    await expect(nameOf(page, "Later")).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(await names()).toContain("Later");
  });
}
