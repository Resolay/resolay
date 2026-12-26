import { randomBytes } from "node:crypto";
import {
  type ActorId,
  createAgentRoute,
  createCommentRoute,
  createOutcomeRoute,
  createTaskRoute,
  createTeamRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  updateAgentRoute,
  updateTaskRoute,
  updateUserRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

async function suspendedTeam() {
  const { api, project } = await workspace();
  const tag = randomBytes(3).toString("hex");
  const viewer = await newReader(api, project, `Viewer ${tag}`);
  const active = await newReader(api, project, `Eva ${tag}`);
  const eva = await newReader(api, project, `Eva ${tag}`);
  const tom = await newReader(api, project, `Tom ${tag}`);
  const team = await viewer.api.request(createTeamRoute, {
    body: { key: `S${tag.toUpperCase()}`, name: `Suspended ${tag}` },
  });
  const join = (actorId: ActorId) =>
    viewer.api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId },
      body: { role: "member" },
    });
  await api.request(updateUserRoute, {
    params: { id: tom.user.id },
    body: { role: "admin" },
  });
  const agentOf = (by: typeof api, name: string) =>
    by.request(createAgentRoute, {
      body: {
        displayName: `${name} ${tag}`,
        handle: `${name.toLowerCase()}-${tag}`,
      },
    });
  const coder = await agentOf(api, "Coder");
  const tester = await agentOf(tom.api, "Tester");
  for (const { id } of [active.user, eva.user, tom.user, coder, tester])
    await join(id);
  const assigned = async (title: string, assigneeId: ActorId) =>
    (
      await viewer.api.request(createTaskRoute, {
        body: { projectId: team.id, title, assigneeId },
      })
    ).task;
  const tasks = {
    active: await assigned("Water the beds", active.user.id),
    eva: await assigned("Paint the fence", eva.user.id),
    tom: await assigned("Fix the gate", tom.user.id),
    coder: await assigned("Sort the seeds", coder.id),
    tester: await assigned("Check the locks", tester.id),
  };
  const params = { ref: tasks.tom.identifier };
  await tom.api.request(createCommentRoute, {
    params,
    body: { body: `The hinge is rusty, @${eva.user.handle}` },
  });
  await viewer.api.request(updateTaskRoute, {
    params,
    body: { delegateId: eva.user.id, handoffNote: "Please order a hinge" },
  });
  for (const id of [coder.id, tester.id])
    await api.request(updateAgentRoute, {
      params: { id },
      body: { deactivated: true },
    });
  const setSuspended = (id: ActorId, deactivated: boolean) =>
    api.request(updateUserRoute, { params: { id }, body: { deactivated } });
  await setSuspended(eva.user.id, true);
  await setSuspended(tom.user.id, true);
  return { tag, viewer, active, eva, tom, team, tasks, setSuspended };
}

const rowOf = (page: Page, title: string) =>
  page
    .getByRole("main")
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: title }) });

async function openAssigneeFilter(page: Page) {
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Assignee", exact: true }).click();
  return page.getByRole("menu", { name: "Assignee" });
}

test("a team's rows, groups, assignee filter and chip name suspended people and agents, with the handle for a shared name, until they are unsuspended", async ({
  page,
}) => {
  const { tag, viewer, active, eva, tom, team, setSuspended } =
    await suspendedTeam();
  await signIn(page, viewer.credentials);
  await page.goto(`/teams/${team.key}`);
  await expect(rowOf(page, "Paint the fence")).toContainText(
    `Eva ${tag} (suspended)`,
  );
  await expect(rowOf(page, "Fix the gate")).toContainText(
    `Tom ${tag} (suspended)`,
  );
  await expect(rowOf(page, "Sort the seeds")).toContainText(
    `Coder ${tag} (suspended)`,
  );
  await expect(rowOf(page, "Water the beds")).not.toContainText("suspended");
  await expect(page.getByText("former member")).toHaveCount(0);

  const filter = await openAssigneeFilter(page);
  const choice = (name: string) =>
    filter.getByRole("menuitemcheckbox", { name, exact: true });
  await expect(choice(`Eva ${tag} @${active.user.handle}`)).toBeVisible();
  await expect(choice(`Tom ${tag} (suspended)`)).toBeVisible();
  await choice(`Eva ${tag} (suspended) @${eva.user.handle}`).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Active filters" }),
  ).toContainText(`Assignee is Eva ${tag} (suspended) @${eva.user.handle}`);
  await expect(page.getByRole("main").getByRole("listitem")).toHaveCount(1);
  await page.getByRole("button", { name: "Clear filters" }).click();

  await page.getByRole("button", { name: "Display options" }).click();
  await page
    .getByRole("group", { name: "Grouping" })
    .getByRole("menuitemradio", { name: "Assignee", exact: true })
    .click();
  await page.keyboard.press("Escape");
  const headings = page.getByRole("main").locator("h2");
  for (const heading of [
    `Eva ${tag} (suspended)@${eva.user.handle}`,
    `Coder ${tag} (suspended) · agent of Ada Admin`,
    `Tester ${tag} (suspended) · agent of Tom ${tag} (suspended)`,
  ])
    await expect(headings.filter({ hasText: heading })).toHaveCount(1);

  await setSuspended(tom.user.id, false);
  const refreshed = page.waitForResponse(/\/api\/v1\/actors/);
  await page.clock.setFixedTime(Date.now() + 31_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await refreshed;
  await expect(
    headings.filter({
      hasText: `Tester ${tag} (suspended) · agent of Tom ${tag}`,
    }),
  ).not.toContainText(`Tom ${tag} (suspended)`);
});

test("a task and the Activity page name suspended people, and pickers and mentions leave them out", async ({
  page,
}) => {
  const { tag, viewer, active, eva, tasks } = await suspendedTeam();
  await signIn(page, viewer.credentials);
  await page.goto(`/tasks/${tasks.tom.identifier}`);
  const assignee = page.getByRole("button", { name: /^Assignee: / });
  await expect(assignee).toHaveText(`Tom ${tag} (suspended)`);
  const activity = page.getByRole("region", { name: "Activity" });
  await expect(activity.getByRole("article")).toContainText([
    `Tom ${tag} (suspended)`,
  ]);
  await expect(activity).toContainText(
    `The hinge is rusty, Eva ${tag} (suspended)`,
  );
  await expect(activity).toContainText("Please order a hinge");
  await expect(page.getByText("former member")).toHaveCount(0);

  await assignee.click();
  const picker = page.getByRole("menu");
  await expect(
    picker.getByRole("menuitem", { name: active.user.displayName }),
  ).toHaveCount(1);
  await expect(
    picker.getByRole("menuitem", { name: `Tom ${tag}` }),
  ).toHaveCount(0);
  await expect(picker).not.toContainText("suspended");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Delegate to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  const delegates = dialog.getByLabel("Delegate").getByRole("option");
  await expect(delegates.filter({ hasText: `Eva ${tag}` })).toHaveCount(1);
  await expect(delegates.filter({ hasText: `Tom ${tag}` })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.getByLabel("Comment", { exact: true }).click();
  await page.keyboard.type("@Eva");
  const suggested = page.getByRole("listbox").getByRole("option");
  await expect(suggested.filter({ hasText: active.user.handle })).toHaveCount(
    1,
  );
  await expect(suggested.filter({ hasText: eva.user.handle })).toHaveCount(0);

  await page.goto("/activity");
  const entries = page.getByRole("list", { name: "Activity entries" });
  await expect(
    entries
      .getByRole("listitem")
      .filter({ hasText: `delegated to Eva ${tag} (suspended)` }),
  ).toHaveCount(1);
  await expect(
    entries
      .getByRole("listitem")
      .filter({ hasText: `Tom ${tag} (suspended) commented on` }),
  ).toHaveCount(1);
});

test("a project shows its suspended lead by name, and the lead and member choices leave suspended people out", async ({
  page,
}) => {
  const { tag, viewer, active, tom, team, setSuspended } =
    await suspendedTeam();
  await setSuspended(tom.user.id, false);
  const outcome = await viewer.api.request(createOutcomeRoute, {
    body: { name: `Repairs ${tag}`, leadTeamId: team.id, leadId: tom.user.id },
  });
  await setSuspended(tom.user.id, true);
  await signIn(page, viewer.credentials);
  await page.goto(`/project/${outcome.id}`);
  const lead = page.getByRole("button", { name: /^Lead: / });
  await expect(lead).toHaveText(`Tom ${tag} (suspended)`);
  await lead.click();
  const people = page.getByRole("menu").getByRole("menuitem");
  await expect(people.filter({ hasText: active.user.displayName })).toHaveCount(
    1,
  );
  await expect(people.filter({ hasText: `Tom ${tag}` })).toHaveCount(0);

  await page.goto(`/teams/${team.key}/settings`);
  await viewer.api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: tom.user.id },
  });
  await page.reload();
  const candidates = page.getByLabel("Add member").getByRole("option");
  await expect(candidates.filter({ hasText: "Ada Admin" })).toHaveCount(1);
  await expect(candidates.filter({ hasText: `Tom ${tag}` })).toHaveCount(0);
});

const longName = "Alexandria Catherine Montgomery Fitzwilliam";

async function expectWordVisible(scope: Locator, label: string) {
  const text = scope.getByText("(suspended)");
  await expect(text).toHaveCount(1);
  await expect
    .poll(() =>
      text.evaluate((element) => {
        const node = [...element.childNodes].find((child) =>
          child.textContent?.includes("(suspended)"),
        );
        if (!node) return "no text";
        const range = document.createRange();
        const start = node.textContent?.indexOf("(suspended)") ?? 0;
        range.setStart(node, start);
        range.setEnd(node, start + "(suspended)".length);
        const word = range.getBoundingClientRect();
        let box: Element | null = element;
        for (; box && box !== document.body; box = box.parentElement) {
          const { left, right } = box.getBoundingClientRect();
          const clips = getComputedStyle(box).overflowX !== "visible";
          if (clips && (word.left < left - 1 || word.right > right + 1))
            return "cut";
        }
        return word.left >= 0 && word.right <= innerWidth ? "visible" : "cut";
      }),
    )
    .toBe("visible");
  await expect(scope.getByTitle(label, { exact: true })).toBeVisible();
}

const visibleLetters = (scope: Locator, label: string) =>
  scope.getByTitle(label, { exact: true }).evaluate((element) => {
    const clipped = element.firstElementChild;
    const text = clipped?.firstChild;
    if (!clipped || !text) return 0;
    const ellipsis = 14;
    const end = clipped.getBoundingClientRect().right - ellipsis;
    return [...(text.textContent ?? "")].filter((letter, index) => {
      const range = document.createRange();
      range.setStart(text, index);
      range.setEnd(text, index + 1);
      return letter !== " " && range.getBoundingClientRect().right <= end;
    }).length;
  });

for (const width of [1280, 390]) {
  test(`a long name leaves six letters and the word suspended visible in rows and cards, and the word in the filter and its chip at ${width} pixels`, async ({
    page,
  }) => {
    const { api, project } = await workspace();
    const tag = randomBytes(3).toString("hex").toUpperCase();
    const viewer = await newReader(api, project);
    const name = `${longName} ${tag}`;
    const gone = await newReader(api, project, name);
    const team = await viewer.api.request(createTeamRoute, {
      body: { key: `L${tag}`, name: `Long ${tag}` },
    });
    await viewer.api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: gone.user.id },
      body: { role: "member" },
    });
    await viewer.api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        title: "Oil the hinges",
        assigneeId: gone.user.id,
      },
    });
    await api.request(updateUserRoute, {
      params: { id: gone.user.id },
      body: { deactivated: true },
    });
    const label = `${name} (suspended)`;
    await page.setViewportSize({ width, height: 844 });
    await signIn(page, viewer.credentials);
    await page.goto(`/teams/${team.key}`);
    await expectWordVisible(rowOf(page, "Oil the hinges"), label);
    expect(
      await visibleLetters(rowOf(page, "Oil the hinges"), label),
    ).toBeGreaterThanOrEqual(6);
    await page.goto(`/teams/${team.key}?view=board`);
    await expectWordVisible(rowOf(page, "Oil the hinges"), label);
    expect(
      await visibleLetters(rowOf(page, "Oil the hinges"), label),
    ).toBeGreaterThanOrEqual(6);
    const filter = await openAssigneeFilter(page);
    const option = filter.getByRole("menuitemcheckbox", { name: label });
    await expectWordVisible(option, label);
    await option.click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expectWordVisible(
      page.getByRole("region", { name: "Active filters" }),
      label,
    );
  });
}

test("Refresh on the Activity page also reads the people again", async ({
  page,
}) => {
  const { tag, viewer, tom, setSuspended } = await suspendedTeam();
  await signIn(page, viewer.credentials);
  await page.goto("/activity");
  const entries = page.getByRole("list", { name: "Activity entries" });
  const comment = entries.getByRole("listitem").filter({
    hasText: "The hinge is rusty",
  });
  const assignment = entries.getByRole("listitem").filter({
    hasText: `delegated to Eva ${tag}`,
  });
  await expect(assignment).toContainText("(suspended)");
  await expect(comment).toContainText(`Tom ${tag} (suspended) commented on`);
  await setSuspended(tom.user.id, false);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(comment).toContainText(`Tom ${tag} commented on`);
});
