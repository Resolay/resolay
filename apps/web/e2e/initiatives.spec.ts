import {
  archiveOutcomeRoute,
  CreateInitiative,
  createInitiativeRoute,
  createMilestoneRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  getInitiativeOutcomeRoute,
  getInitiativeRoute,
  type Initiative,
  listInitiativesRoute,
  listMilestonesRoute,
  listMilestoneTasksRoute,
  listStatusesRoute,
  meRoute,
  type OutcomeId,
  type ProblemSlug,
  problemCatalog,
  problemType,
  type RequiredWorkPage,
  type RequiredWorkTask,
  removeProjectMemberRoute,
  saveInitiativeOutcomeRoute,
  setProjectMemberRoute,
  type UpdateInitiative,
  updateInitiativeRoute,
  updateTaskRoute,
  visibleWorkNotice,
} from "@resolay/schema";
import { idempotencyKey } from "@resolay/sdk";
import { answered, returnToWindow, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, type Route, test } from "./test.ts";

test.use({ serviceWorkers: "block", locale: "en-US", timezoneId: "UTC" });

async function projectWithTasks() {
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, {
    body: { key: `I${uniqueSuffix().toUpperCase()}`, name: "Launch" },
  });
  const project = await api.request(createOutcomeRoute, {
    body: { name: "Customer portal", leadTeamId: team.id },
  });
  const add = (title: string) =>
    api.request(createTaskRoute, {
      body: { title, projectId: team.id, outcomeId: project.id },
    });
  const tasks = [await add("Sign up"), await add("Send mail")] as const;
  const me = await api.request(meRoute);
  return { api, me, team, project, tasks, path: `/project/${project.id}` };
}

type Fixture = Awaited<ReturnType<typeof projectWithTasks>>;

function workPage(
  data: RequiredWorkTask[],
  { remaining = 0, needsReview = 0 } = {},
  nextCursor: string | null = null,
): RequiredWorkPage {
  const required = remaining + needsReview;
  return {
    data,
    nextCursor,
    notice: visibleWorkNotice,
    counts: {
      initial: required,
      added: 0,
      excluded: 0,
      required,
      eligible: remaining,
      needsReview,
      completed: 0,
      remaining,
      canceled: 0,
    },
    completion: remaining ? 0 : null,
  };
}

const workRow = ({ task }: Fixture["tasks"][number]): RequiredWorkTask => ({
  id: task.id,
  identifier: task.identifier,
  title: task.title,
  statusId: task.statusId,
  assigneeId: task.assigneeId,
  delegateId: task.delegateId,
  teamId: task.projectId,
  outcomeId: task.outcomeId,
  statusType: "unstarted",
  origin: "initial",
  included: true,
  reviewReasons: [],
});

function refuse(route: Route, slug: ProblemSlug) {
  const { status, title } = problemCatalog[slug];
  return route.fulfill({
    status,
    contentType: "application/problem+json",
    json: { type: problemType(slug), title, status },
  });
}

async function openPlanning(page: Page, { project }: Fixture) {
  const saved: Initiative[] = [];
  const byKey = new Map<string, Initiative>();
  const requests: { key: string; tag: string; body: CreateInitiative }[] = [];
  const etag = () => `"set.${saved.length}"`;
  const add = (body: CreateInitiative) => {
    const item: Initiative = {
      id: crypto.randomUUID() as Initiative["id"],
      homeOutcomeId: project.id,
      name: body.name,
      goal: body.goal,
      ownerId: body.ownerId,
      targetOn: body.targetOn,
      ownerNeedsReassignment: false,
      withdrawn: false,
      etag: '"item.1"',
    };
    saved.unshift(item);
    return item;
  };
  let loseNextAnswer = false;
  await page.route("**/api/v1/outcomes/*/initiatives*", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      const { searchParams } = new URL(request.url());
      const withdrawn = searchParams.get("withdrawn") === "true";
      const data = searchParams.has("linked")
        ? []
        : saved.filter((item) => item.withdrawn === withdrawn);
      return route.fulfill({
        json: { data, nextCursor: null, etag: etag() },
      });
    }
    const headers = request.headers();
    const key = headers["idempotency-key"] ?? "";
    const tag = headers["if-match"] ?? "";
    const body = CreateInitiative.parse(request.postDataJSON());
    requests.push({ key, tag, body });
    const before = byKey.get(key);
    if (!before && tag !== etag())
      return route.fulfill({
        status: 412,
        contentType: "application/problem+json",
        json: {
          type: problemType("precondition-failed"),
          title: "The initiatives changed",
          status: 412,
        },
      });
    const item = before ?? add(body);
    byKey.set(key, item);
    if (loseNextAnswer) {
      loseNextAnswer = false;
      return route.abort("connectionreset");
    }
    return route.fulfill({ status: 201, json: item });
  });
  await page.route("**/api/v1/initiatives/*", (route) =>
    route.fulfill({
      json: saved.find(({ id }) => route.request().url().endsWith(id)),
    }),
  );
  await page.route("**/api/v1/initiatives/*/outcomes*", (route) => {
    const home = { ...project, linked: true, etag: '"link.1"' };
    return route.fulfill({ json: { data: [home], nextCursor: null } });
  });
  let work = (_: URLSearchParams): RequiredWorkPage | ProblemSlug =>
    workPage([]);
  await page.route("**/api/v1/initiatives/*/tasks*", (route) => {
    const answer = work(new URL(route.request().url()).searchParams);
    return typeof answer === "string"
      ? refuse(route, answer)
      : route.fulfill({ json: answer });
  });
  return {
    saved,
    requests,
    add,
    answerWork: (next: typeof work) => {
      work = next;
    },
    loseTheNextAnswer: () => {
      loseNextAnswer = true;
    },
  };
}

const section = (page: Page) =>
  page.getByRole("region", { name: "Initiatives" });
const dialogOf = (page: Page) =>
  page.getByRole("dialog", { name: "Create initiative" });
const save = (page: Page) =>
  dialogOf(page).getByRole("button", { name: "Create initiative" });

async function fillFields(page: Page) {
  await section(page)
    .getByRole("button", { name: "Create initiative" })
    .press("Enter");
  const dialog = dialogOf(page);
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.type("Open the pilot");
  await dialog.getByRole("textbox", { name: "Goal" }).focus();
  await page.keyboard.type("Anyone can sign up.");
  await dialog.getByLabel("Owner").selectOption({ label: "Ada Admin" });
  await dialog.getByLabel("Target date").fill("2031-03-31");
}

async function fillIn(page: Page) {
  await fillFields(page);
  const dialog = dialogOf(page);
  await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(save(page)).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "Sign up" }).press("Space");
}

test("creates an initiative and opens it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await projectWithTasks();
  const planning = await openPlanning(page, fixture);
  await openSignedIn(page, fixture.api, fixture.path);
  await expect(section(page)).toContainText("No initiatives yet.");
  await fillIn(page);
  await expect(dialogOf(page)).toContainText(
    "Everyone who can open this project, now or later, sees the name, goal, owner and target date.",
  );
  await expectNoHorizontalScroll(page);
  await save(page).press("Enter");
  await expect(
    page.getByRole("heading", { name: "Open the pilot" }),
  ).toBeFocused();
  expect(planning.requests.map(({ body }) => body.taskIds)).toEqual([
    [fixture.tasks[0]?.task.id],
  ]);
  await expect(page.getByText("Anyone can sign up.")).toBeVisible();
  await expect(page.getByText("Mar 31, 2031")).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.getByRole("link", { name: "Customer portal" }).click();
  await expect(
    section(page).getByRole("link", { name: "Open the pilot" }),
  ).toBeVisible();
  await expect(section(page)).toContainText("Ada Admin");
});

test("shows nothing on the project page while planning is closed", async ({
  page,
}) => {
  const { api, path } = await projectWithTasks();
  await page.route(/\/api\/v1\/(outcomes\/[^/]+\/)?initiatives/, (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/problem+json",
      json: {
        type: problemType("planning-suspended"),
        title: "Planning is not available",
        status: 503,
      },
    }),
  );
  const closed = answered(page, "GET", /\/initiatives$/);
  await openSignedIn(page, api, path);
  expect((await closed).status()).toBe(503);
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await expect(section(page)).toHaveCount(0);
  await expect(page.getByText(/initiative/i)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.goto("/initiative/00000000-0000-7000-8000-000000000000");
  await expect(
    page.getByRole("heading", { name: "Planning temporarily unavailable" }),
  ).toBeVisible();
});

test("saves once when the answer is lost", async ({ page }) => {
  const fixture = await projectWithTasks();
  const planning = await openPlanning(page, fixture);
  await openSignedIn(page, fixture.api, fixture.path);
  await fillIn(page);
  planning.loseTheNextAnswer();
  await save(page).click();
  await expect(dialogOf(page).getByRole("alert")).toContainText(
    "It’s unclear whether this initiative was saved.",
  );
  await page.reload();
  await section(page)
    .getByRole("button", { name: "Create initiative" })
    .click();
  await expect(dialogOf(page).getByLabel("Name")).toHaveValue("Open the pilot");
  await save(page).click();
  await expect(
    page.getByRole("heading", { name: "Open the pilot" }),
  ).toBeVisible();
  expect(planning.saved).toHaveLength(1);
  expect(planning.requests).toHaveLength(2);
  expect(planning.requests[1]).toEqual(planning.requests[0]);
});

test("does not deny an earlier save after an edit", async ({ page }) => {
  const fixture = await projectWithTasks();
  const planning = await openPlanning(page, fixture);
  await openSignedIn(page, fixture.api, fixture.path);
  await fillIn(page);
  planning.loseTheNextAnswer();
  await save(page).click();
  const alert = dialogOf(page).getByRole("alert");
  await expect(alert).toContainText("It’s unclear");
  await dialogOf(page).getByLabel("Name").fill("Open the first pilot");
  await page.route(
    "**/api/v1/outcomes/*/initiatives*",
    (route) =>
      route.request().method() === "GET"
        ? route.abort("connectionreset")
        : route.fallback(),
    { times: 2 },
  );
  await save(page).click();
  await expect(alert).toContainText(
    "Your earlier save may be in this list, or withdrawn since.",
  );
  await expect(alert.getByRole("listitem")).toHaveCount(0);
  await save(page).click();
  await expect(alert.getByRole("listitem")).toHaveText(["Open the pilot"]);
  await expect(alert).not.toContainText("was not saved");
  await page.reload();
  await section(page)
    .getByRole("button", { name: "Create initiative" })
    .click();
  await expect(alert).toContainText("Your earlier save may be in this list");
  expect(planning.saved).toHaveLength(1);
});

test("keeps the draft when the list changed", async ({ page }) => {
  const fixture = await projectWithTasks();
  const planning = await openPlanning(page, fixture);
  await openSignedIn(page, fixture.api, fixture.path);
  await fillIn(page);
  planning.add({
    name: "Added by a teammate",
    goal: "Ready",
    ownerId: fixture.me.id,
    targetOn: "2031-01-01",
    taskIds: [],
  });
  await save(page).click();
  const dialog = dialogOf(page);
  await expect(dialog.getByRole("alert")).toContainText("Added by a teammate");
  await expect(dialog.getByLabel("Name")).toHaveValue("Open the pilot");
  await expect(dialog.getByRole("checkbox", { name: "Sign up" })).toBeChecked();
  await save(page).click();
  await expect(
    page.getByRole("heading", { name: "Open the pilot" }),
  ).toBeVisible();
  expect(planning.saved).toHaveLength(2);
});

async function openInitiative(page: Page, fixture: Fixture) {
  const planning = await openPlanning(page, fixture);
  const { id } = planning.add({
    name: "Open the pilot",
    goal: "Anyone can sign up.",
    ownerId: fixture.me.id,
    targetOn: "2031-03-31",
    taskIds: [],
  });
  await page.route("**/api/v1/events*", () => {});
  const open = () => openSignedIn(page, fixture.api, `/initiative/${id}`);
  return { ...planning, open };
}

const taskLink = (page: Page, title: string) =>
  page.getByRole("link", { name: title });

test("opens the tasks behind each number", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await projectWithTasks();
  const [signUp, sendMail] = fixture.tasks;
  const initiative = await openInitiative(page, fixture);
  initiative.answerWork((query) => {
    if (query.get("bucket") === "canceled") return "rate-limited";
    const rows = {
      remaining: [workRow(signUp)],
      needsReview: [
        { ...workRow(sendMail), reviewReasons: ["outsideScope" as const] },
      ],
    }[query.get("bucket") as "remaining" | "needsReview"];
    return workPage(rows ?? [], { remaining: 1, needsReview: 1 });
  });
  await initiative.open();
  await expect(taskLink(page, "Sign up")).toBeVisible();
  await expect(taskLink(page, "Send mail")).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await page.getByRole("link", { name: "Needs review 1" }).click();
  await expect(page).toHaveURL(/show=needsReview/);
  await expect(taskLink(page, "Send mail")).toBeVisible();
  await expect(taskLink(page, "Sign up")).toHaveCount(0);
  await expect(
    page.getByText("Outside the initiative’s projects"),
  ).toBeVisible();
  await page.getByRole("link", { name: "Completed 0" }).click();
  await expect(page.getByText("No tasks behind this number.")).toBeVisible();
  await page.goBack();
  await expect(taskLink(page, "Send mail")).toBeVisible();
  await page.goBack();
  await expect(taskLink(page, "Sign up")).toBeVisible();
  await page.getByRole("link", { name: "Canceled 0" }).click();
  const canceled = page.getByRole("region", { name: "Tasks: Canceled" });
  await expect(
    canceled.getByRole("button", { name: "Try again" }),
  ).toBeVisible();
  await expect(canceled.getByRole("link")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Remaining 1" })).toBeVisible();
});

test("shows no zero when the work cannot load", async ({ page }) => {
  const initiative = await openInitiative(page, await projectWithTasks());
  initiative.answerWork(() => "forbidden");
  await initiative.open();
  await expect(page.getByRole("alert")).toContainText("Something went wrong");
  await expect(page.getByRole("link", { name: /^Remaining/ })).toHaveCount(0);
  await expect(page.getByText("No eligible active work")).toHaveCount(0);
  await expect(page.getByText("No tasks behind this number.")).toHaveCount(0);
  initiative.answerWork(() => workPage([], {}, "older"));
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("link", { name: "Remaining 0" })).toBeVisible();
  await expect(page.getByText("No eligible active work")).toBeVisible();
  let reads = 0;
  page.on("request", (request) => {
    if (/\/initiatives\/[^/]+$/.test(request.url())) reads += 1;
  });
  initiative.answerWork(() => "forbidden");
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByRole("link", { name: /^Remaining/ })).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("Something went wrong");
  await page.route("**/api/v1/initiatives/*", (route) =>
    refuse(route, "not-found"),
  );
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  expect(reads).toBe(2);
});

test("starts the list again when the counts change", async ({ page }) => {
  const fixture = await projectWithTasks();
  const [signUp, sendMail] = fixture.tasks;
  const initiative = await openInitiative(page, fixture);
  let remaining = 2;
  let refused = false;
  initiative.answerWork((query) => {
    if (query.get("cursor")) {
      remaining = 3;
      refused = true;
      return workPage([workRow(sendMail)], { remaining });
    }
    if (refused) return "rate-limited";
    return workPage([workRow(signUp)], { remaining }, "older");
  });
  await initiative.open();
  await expect(page.getByRole("link", { name: "Remaining 2" })).toBeVisible();
  await page.getByRole("button", { name: "Load more" }).click();
  const again = page.getByRole("button", { name: "Try again" });
  await expect(again).toBeVisible();
  await expect(page.getByRole("link", { name: "Remaining 3" })).toBeVisible();
  refused = false;
  await again.click();
  await expect(taskLink(page, "Sign up")).toBeVisible();
  await expect(taskLink(page, "Send mail")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Load more" })).toBeVisible();
  refused = true;
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(again).toBeVisible();
  await expect(page.getByRole("link", { name: "Remaining 3" })).toBeVisible();
});

async function savedInitiative() {
  const fixture = await projectWithTasks();
  const { api, me, project, tasks } = fixture;
  const { etag } = await api.request(listInitiativesRoute, {
    params: { id: project.id },
  });
  const saved = await api.request(createInitiativeRoute, {
    params: { id: project.id },
    headers: { "idempotency-key": idempotencyKey(), "if-match": etag },
    body: {
      name: "Open the pilot",
      goal: "Anyone can sign up.",
      ownerId: me.id,
      targetOn: "2031-03-31",
      taskIds: tasks.map(({ task }) => task.id),
    },
  });
  const params = { id: saved.id };
  const read = () => api.request(getInitiativeRoute, { params });
  const changeByAnother = async (body: UpdateInitiative) => {
    const { etag } = await read();
    const headers = { "idempotency-key": idempotencyKey(), "if-match": etag };
    return api.request(updateInitiativeRoute, { params, headers, body });
  };
  const path = `/initiative/${saved.id}`;
  return { ...fixture, id: saved.id, read, changeByAnother, path };
}

const editDialog = (page: Page) =>
  page.getByRole("dialog", { name: "Edit initiative" });

async function rename(page: Page, name: string) {
  await page.getByRole("button", { name: "Edit", exact: true }).press("Enter");
  await editDialog(page).getByLabel("Name").fill(name);
}

const saveEdit = (page: Page) =>
  editDialog(page).getByRole("button", { name: "Save" }).press("Enter");

test("edits an initiative that someone else changed meanwhile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, read, changeByAnother, path } = await savedInitiative();
  await openSignedIn(page, api, path);
  await rename(page, "Open the first pilot");
  const dialog = editDialog(page);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await changeByAnother({ targetOn: "2031-06-30" });
  await saveEdit(page);
  await expect(dialog.getByRole("alert")).toContainText(
    "This initiative changed, so nothing was saved.",
  );
  await expect(dialog.getByLabel("Name")).toHaveValue("Open the first pilot");
  await expect(dialog.getByLabel("Target date")).toHaveValue("2031-06-30");
  await expectNoHorizontalScroll(page);
  await changeByAnother({ name: "Open the other pilot" });
  await page.reload();
  await page.getByRole("button", { name: "Edit", exact: true }).press("Enter");
  await saveEdit(page);
  await expect(dialog.getByRole("alert")).toContainText(
    "Name is now: Open the other pilot",
  );
  await saveEdit(page);
  await expect(
    page.getByRole("heading", { name: "Open the first pilot" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Edit", exact: true }),
  ).toBeFocused();
  expect(await read()).toMatchObject({
    name: "Open the first pilot",
    targetOn: "2031-06-30",
  });
});

test("names the withdrawn state in an open form and on the page", async ({
  page,
}) => {
  const { api, changeByAnother, path } = await savedInitiative();
  await openSignedIn(page, api, path);
  await rename(page, "Open the first pilot");
  await changeByAnother({ withdrawn: true });
  await saveEdit(page);
  const alert = editDialog(page).getByRole("alert");
  await expect(alert).toContainText("nothing was saved");
  await expect(alert).toContainText("This initiative is withdrawn");
  await expect(alert).not.toContainText("save again");
  await page.reload();
  await expect(page.getByRole("alert")).toContainText(
    "This initiative is withdrawn.",
  );
  await expect(
    page.getByRole("heading", { name: "Open the pilot" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Edit", exact: true }),
  ).toHaveCount(0);
});

test("saves an edit once when the answer is lost", async ({ page }) => {
  const { api, read, path } = await savedInitiative();
  const sent: unknown[] = [];
  await page.route("**/api/v1/initiatives/*", async (route) => {
    const request = route.request();
    if (request.method() !== "PATCH") return route.fallback();
    const headers = request.headers();
    sent.push([
      headers["idempotency-key"],
      headers["if-match"],
      request.postDataJSON(),
    ]);
    if (sent.length > 1) return route.fallback();
    await route.fetch();
    return route.abort("connectionreset");
  });
  await openSignedIn(page, api, path);
  await rename(page, "Open the first pilot");
  await saveEdit(page);
  await expect(editDialog(page).getByRole("alert")).toContainText(
    "It’s unclear whether your changes were saved.",
  );
  const { etag } = await read();
  await saveEdit(page);
  await expect(editDialog(page)).toHaveCount(0);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect((await read()).etag).toBe(etag);
});

test("excludes and restores a task, and the counts follow", async ({
  page,
}) => {
  const { api, tasks, path } = await savedInitiative();
  const { identifier } = tasks[1].task;
  const count = (name: string) => page.getByRole("link", { name, exact: true });
  await openSignedIn(page, api, path);
  await page
    .getByRole("button", { name: `Exclude ${identifier}` })
    .press("Enter");
  await expect(count("Remaining 1")).toBeVisible();
  await expect(count("Excluded 1")).toBeVisible();
  await expect(taskLink(page, "Send mail")).toHaveCount(0);
  await expect(taskLink(page, "Sign up")).toBeFocused();
  await count("Excluded 1").click();
  await page
    .getByRole("button", { name: `Restore ${identifier}` })
    .press("Enter");
  await expect(count("Remaining 2")).toBeVisible();
  await expect(count("Excluded 0")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Tasks: Excluded" }),
  ).toBeFocused();
});

async function savedMilestones() {
  const fixture = await projectWithTasks();
  const { api, project, tasks } = fixture;
  const params = { id: project.id };
  const list = () => api.request(listMilestonesRoute, { params });
  const add = async (
    name: string,
    targetOn: string,
    { task }: Fixture["tasks"][number],
  ) => {
    const { etag } = await list();
    const headers = { "idempotency-key": idempotencyKey(), "if-match": etag };
    const body = { name, targetOn, taskIds: [task.id] };
    return api.request(createMilestoneRoute, { params, headers, body });
  };
  const pilot = await add("Pilot", "2031-03-31", tasks[0]);
  const launch = await add("Launch day", "2031-06-30", tasks[1]);
  const counts = async ({ id }: typeof pilot) =>
    (await api.request(listMilestoneTasksRoute, { params: { id } })).counts;
  return { ...fixture, list, pilot, launch, counts };
}

const count = (page: Page, name: string) =>
  page.getByRole("link", { name, exact: true });

async function moveToLaunch(page: Page, identifier: string) {
  await page
    .getByRole("button", { name: `Move to milestone: ${identifier}` })
    .press("Enter");
  await page.getByRole("button", { name: "Launch day" }).press("Enter");
}

test("creates a milestone and keeps the draft of an occupied task", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, project, path } = await projectWithTasks();
  await openSignedIn(page, api, path);
  const milestones = page.getByRole("region", { name: "Milestones" });
  const dialog = page.getByRole("dialog", { name: "Create milestone" });
  const create = async (name: string) => {
    await milestones
      .getByRole("button", { name: "Create milestone" })
      .press("Enter");
    await dialog.getByLabel("Name").fill(name);
    await dialog.getByLabel("Target date").fill("2031-03-31");
    await dialog.getByRole("checkbox", { name: "Sign up" }).press("Space");
    await dialog
      .getByRole("button", { name: "Create milestone" })
      .press("Enter");
  };
  await create("Pilot");
  await expect(page.getByRole("heading", { name: "Pilot" })).toBeFocused();
  await expect(count(page, "Remaining 1")).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.getByRole("link", { name: "Customer portal" }).click();
  await expect(milestones).toContainText("0 of 1 tasks done");
  await create("Launch day");
  await expect(dialog.getByRole("alert")).toContainText(
    "already in another milestone of this project",
  );
  await expect(dialog.getByLabel("Name")).toHaveValue("Launch day");
  await expect(dialog.getByRole("checkbox", { name: "Sign up" })).toBeChecked();
  const saved = await api.request(listMilestonesRoute, {
    params: { id: project.id },
  });
  expect(saved.data).toMatchObject([{ name: "Pilot", targetOn: "2031-03-31" }]);
});

test("moves a task and both milestones change", async ({ page }) => {
  const { api, tasks, pilot, launch, counts, path } = await savedMilestones();
  await openSignedIn(page, api, `/milestone/${pilot.id}`);
  await moveToLaunch(page, tasks[0].task.identifier);
  await expect(count(page, "Required 0")).toBeVisible();
  await expect(count(page, "Excluded 1")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Tasks: Remaining" }),
  ).toBeFocused();
  await page.goto(`/milestone/${launch.id}`);
  await expect(count(page, "Required 2")).toBeVisible();
  expect(await counts(launch)).toMatchObject({ added: 1, required: 2 });
  await page.goto(path);
  await expect(
    page.getByRole("region", { name: "Milestones" }).getByRole("link"),
  ).toHaveText(["Pilot", "Launch day"]);
});

test("saves a move once, and not at all after a change", async ({ page }) => {
  const { api, tasks, pilot, launch, counts } = await savedMilestones();
  const { identifier } = tasks[0].task;
  const sent: unknown[] = [];
  await page.route("**/api/v1/milestones/*/tasks/*", async (route) => {
    const request = route.request();
    if (request.method() !== "PUT") return route.fallback();
    const headers = request.headers();
    sent.push([
      request.url(),
      headers["idempotency-key"],
      headers["if-match"],
      request.postDataJSON(),
    ]);
    if (sent.length === 1) {
      const key = identifier.split("-")[0] ?? "";
      const { data } = await api.request(listStatusesRoute, {
        params: { key },
      });
      await api.request(updateTaskRoute, {
        params: { ref: identifier },
        body: { statusId: data.find(({ type }) => type === "started")?.id },
      });
    }
    if (sent.length !== 2) return route.fallback();
    await route.fetch();
    return route.abort("connectionreset");
  });
  await openSignedIn(page, api, `/milestone/${pilot.id}`);
  await moveToLaunch(page, identifier);
  await expect(page.getByRole("alert")).toContainText(
    `${identifier} changed meanwhile, so nothing was saved.`,
  );
  await expect(count(page, "Required 1")).toBeVisible();
  expect(await counts(launch)).toMatchObject({ added: 0 });
  await moveToLaunch(page, identifier);
  await expect(page.getByRole("alert")).toContainText(
    `It’s unclear whether ${identifier} was moved.`,
  );
  await page.getByRole("button", { name: "Try again" }).press("Enter");
  await expect(count(page, "Required 0")).toBeVisible();
  expect(sent).toHaveLength(3);
  expect(sent[2]).toEqual(sent[1]);
  expect(await counts(launch)).toMatchObject({ added: 1, required: 2 });
});

async function secondProject(
  { api, tasks }: Fixture,
  teamId = tasks[0].task.projectId,
) {
  const name = `Marketing ${uniqueSuffix()}`;
  const project = await api.request(createOutcomeRoute, {
    body: { name, leadTeamId: teamId },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { title: "Write copy", projectId: teamId, outcomeId: project.id },
  });
  return { project, task };
}

const projectsOf = (page: Page) =>
  page.getByRole("region", { name: "Projects" });

async function pressEnabled(button: Locator) {
  await expect(button).toBeEnabled();
  await button.press("Enter");
}

async function link(page: Page, name: string) {
  await pressEnabled(
    projectsOf(page).getByRole("button", { name: "Link project" }),
  );
  await page.getByRole("button", { name, exact: true }).press("Enter");
}

const unlink = (page: Page, name: string) =>
  pressEnabled(page.getByRole("button", { name: `Unlink ${name}` }));

test("links a project, requires its task and unlinks it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await savedInitiative();
  const { project, task } = await secondProject(fixture);
  const linked = projectsOf(page).getByRole("link", { name: project.name });
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.message());
    void dialog.accept();
  });
  await openSignedIn(page, fixture.api, fixture.path);
  await link(page, project.name);
  await expect(linked).toBeVisible();
  await page.getByRole("button", { name: "Add task" }).press("Enter");
  const offered = page.getByRole("button", { name: task.identifier });
  await expect(offered).toContainText(project.name);
  await offered.press("Enter");
  await expect(count(page, "Remaining 3")).toBeVisible();
  await expectNoHorizontalScroll(page);
  await unlink(page, project.name);
  await expect(count(page, "Needs review 1")).toBeVisible();
  await expect(linked).toHaveCount(0);
  await expect(
    projectsOf(page).getByRole("link", { name: "Customer portal" }),
  ).toBeFocused();
  expect(asked).toEqual([expect.stringContaining("need review")]);
  await link(page, project.name);
  await expect(count(page, "Needs review 0")).toBeVisible();
});

async function linkInitiative({ api, id }: Linkable, outcomeId: OutcomeId) {
  const params = { id, outcomeId };
  const { etag } = await api.request(getInitiativeOutcomeRoute, { params });
  await api.request(saveInitiativeOutcomeRoute, {
    params,
    headers: { "idempotency-key": idempotencyKey(), "if-match": etag },
    body: { linked: true },
  });
}

type Linkable = Pick<Awaited<ReturnType<typeof savedInitiative>>, "api" | "id">;

async function linkedElsewhere() {
  const fixture = await savedInitiative();
  const { api } = fixture;
  const team = await api.request(createProjectRoute, {
    body: { key: `L${uniqueSuffix().toUpperCase()}`, name: "Outreach" },
  });
  const { project, task } = await secondProject(fixture, team.id);
  const reader = await newReader(api, team);
  await linkInitiative(fixture, project.id);
  return { ...fixture, linked: project, linkedTask: task, reader };
}

test("opens an initiative from a linked project, unless its first project is hidden", async ({
  page,
}) => {
  const { api, project, linked, reader } = await linkedElsewhere();
  let fails = true;
  await page.route(/\/initiatives\?.*linked=true/, (route) =>
    fails ? refuse(route, "not-found") : route.fallback(),
  );
  await openSignedIn(page, api, `/project/${project.id}`);
  const title = section(page).getByRole("link", { name: "Open the pilot" });
  await expect(section(page).getByRole("alert")).toContainText(
    "Initiatives that start in other projects could not load.",
  );
  await expect(title).toBeVisible();
  fails = false;
  await page.goto(`/project/${linked.id}`);
  await expect(section(page)).toContainText("Starts in Customer portal");
  await expect(
    section(page).getByRole("link", { name: "Customer portal" }).locator("bdi"),
  ).toBeVisible();
  await title.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Open the pilot" }),
  ).toBeVisible();

  await openSignedIn(page, reader.api, `/project/${linked.id}`);
  await expect(section(page)).toContainText("No initiatives yet.");
  await expect(title).toHaveCount(0);
});

const projectLists = /\/api\/v1\/outcomes\?/;
const linkedLists = /\/initiatives\?.*linked=true/;

for (const [state, reread] of [
  ["active", "answers"],
  ["archived", "answers"],
  ["archived", "gets a 503"],
  ["archived", "loses the network"],
] as const)
  test(`drops a linked initiative at once when its ${state} first project is refused and the next read ${reread}`, async ({
    page,
  }) => {
    const { api, team, project, linked, reader } = await linkedElsewhere();
    const other = await savedInitiative();
    await linkInitiative(other, linked.id);
    const actorId = reader.user.id;
    for (const { key } of [team, other.team])
      await api.request(setProjectMemberRoute, {
        params: { key, actorId },
        body: { role: "member" },
      });
    if (state === "archived")
      await api.request(archiveOutcomeRoute, { params: { id: project.id } });
    const released = Promise.withResolvers<void>();
    let lost = false;
    const answer = async (route: Route) => {
      if (!lost || reread === "answers") return route.fallback();
      if (reread === "gets a 503") return route.fulfill({ status: 503 });
      return route.abort();
    };
    await page.route(projectLists, answer);
    await page.route(linkedLists, async (route) => {
      if (lost) await released.promise;
      return answer(route);
    });
    const readAlone: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (/\/outcomes\/[^/]+$/.test(pathname)) readAlone.push(pathname);
    });
    const readProjects = async () => {
      const listed = answered(page, "GET", /\/api\/v1\/outcomes$/);
      await section(page)
        .getByRole("button", { name: "Create initiative" })
        .press("Enter");
      await expect(
        dialogOf(page).getByRole("checkbox", { name: "Write copy" }),
      ).toBeVisible();
      await listed;
      await page.keyboard.press("Escape");
    };
    await stopFollowingChanges(page);
    await openSignedIn(page, reader.api, `/project/${linked.id}`);
    const titles = section(page).getByRole("link", { name: "Open the pilot" });
    const origins = section(page).getByRole("link", {
      name: "Customer portal",
    });
    await expect(titles).toHaveCount(2);
    await expect(origins).toHaveCount(2);
    await readProjects();
    const alone = (id: string) =>
      readAlone.some((path) => path.endsWith(`/${id}`));
    expect(alone(project.id)).toBe(state === "archived");
    expect(alone(other.project.id)).toBe(false);

    await api.request(removeProjectMemberRoute, {
      params: { key: team.key, actorId },
    });
    lost = true;
    await (state === "archived" ? returnToWindow(page) : readProjects());
    await expect(titles).toHaveCount(1);
    await expect(titles).toHaveAttribute("href", `/initiative/${other.id}`);
    released.resolve();
    const alert = section(page).getByRole("alert");
    if (reread === "answers") {
      await expect(origins).toHaveCount(1);
      await expect(titles).toHaveCount(1);
      await expect(alert).toHaveCount(0);
      return;
    }
    await expect(alert).toContainText(
      reread === "gets a 503"
        ? "Initiatives that start in other projects could not load."
        : "Project names could not load.",
    );
    await expect(titles).toHaveCount(reread === "gets a 503" ? 0 : 1);
    lost = false;
    await returnToWindow(page);
    await expect(origins).toHaveCount(1);
    await expect(titles).toHaveAttribute("href", `/initiative/${other.id}`);
    await expect(alert).toHaveCount(0);
  });

test("says that an initiative starts elsewhere while the projects cannot load", async ({
  page,
}) => {
  const { api, project, linked, linkedTask, read } = await linkedElsewhere();
  const params = { id: linked.id };
  const { etag } = await api.request(listMilestonesRoute, { params });
  await api.request(createMilestoneRoute, {
    params,
    headers: { "idempotency-key": idempotencyKey(), "if-match": etag },
    body: { name: "Pilot", targetOn: "2031-03-31", taskIds: [linkedTask.id] },
  });
  const own = { name: "Old plan", homeOutcomeId: linked.id, withdrawn: true };
  const withdrawn = { ...(await read()), ...own };
  await page.route(/\/initiatives\?.*withdrawn=true/, (route) =>
    route.fulfill({
      json: { data: [withdrawn], nextCursor: null, etag: '"set.1"' },
    }),
  );
  let fails = true;
  let readsAlone = 0;
  await page.route(projectLists, (route) =>
    fails ? refuse(route, "rate-limited") : route.fallback(),
  );
  page.on("request", (request) => {
    if (request.url().includes(`/outcomes/${project.id}`)) readsAlone += 1;
  });
  await stopFollowingChanges(page);
  await openSignedIn(page, api, `/project/${linked.id}`);
  const alert = section(page).getByRole("alert");
  await expect(alert).toContainText("Project names could not load.");
  await expect(
    section(page).getByRole("link", { name: "Open the pilot" }),
  ).toBeVisible();
  await expect(
    section(page).getByRole("link", { name: "another project" }),
  ).toHaveAttribute("href", `/project/${project.id}`);
  await section(page).getByText("Withdrawn initiatives (1)").press("Enter");
  for (const name of ["Old plan", "Pilot"])
    await expect(page.getByRole("link", { name, exact: true })).toBeVisible();
  await expect(page.getByText("Project names could not load.")).toHaveCount(1);
  fails = false;
  await alert.getByRole("button", { name: "Try again" }).press("Enter");
  await expect(section(page)).toContainText("Starts in Customer portal");
  await expect(alert).toHaveCount(0);
  expect(readsAlone).toBe(0);
});

test("reads both lists again after neither could load", async ({ page }) => {
  const { api, linked, read } = await linkedElsewhere();
  const own = { homeOutcomeId: linked.id, withdrawn: true };
  const withdrawn = { ...(await read()), ...own };
  const linkedRefused = Promise.withResolvers<void>();
  const ownRead = Promise.withResolvers<void>();
  let fails = true;
  await page.route(/\/initiatives\?/, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.has("withdrawn")) {
      await linkedRefused.promise;
      return route.fulfill({
        json: { data: [withdrawn], nextCursor: null, etag: '"set.1"' },
      });
    }
    if (!fails) return route.fallback();
    if (!query.has("linked")) await ownRead.promise;
    await refuse(route, "not-found");
    if (query.has("linked")) linkedRefused.resolve();
  });
  await stopFollowingChanges(page);
  await openSignedIn(page, api, `/project/${linked.id}`);
  const alert = section(page).getByRole("alert");
  await expect(
    section(page).getByText("Withdrawn initiatives (1)"),
  ).toBeVisible();
  await expect(alert).toHaveCount(0);
  ownRead.resolve();
  await expect(alert).toContainText("Initiatives could not load.");
  fails = false;
  await alert.getByRole("button", { name: "Try again" }).press("Enter");
  await expect(section(page)).toContainText("Starts in Customer portal");
  await expect(alert).toHaveCount(0);
});

test("saves a link change once, and not at all after a change", async ({
  page,
}) => {
  const fixture = await savedInitiative();
  const { api, id, path } = fixture;
  const { project } = await secondProject(fixture);
  const params = { id, outcomeId: project.id };
  const read = () => api.request(getInitiativeOutcomeRoute, { params });
  const change = async (linked: boolean) => {
    const { etag } = await read();
    const headers = { "idempotency-key": idempotencyKey(), "if-match": etag };
    const body = { linked };
    await api.request(saveInitiativeOutcomeRoute, { params, headers, body });
  };
  const sent: unknown[] = [];
  await page.route("**/api/v1/initiatives/*/outcomes/*", async (route) => {
    const request = route.request();
    if (request.method() !== "PUT") return route.fallback();
    const headers = request.headers();
    sent.push([
      headers["idempotency-key"],
      headers["if-match"],
      request.postDataJSON(),
    ]);
    if (sent.length === 1) {
      await change(true);
      await change(false);
    }
    if (sent.length !== 3) return route.fallback();
    await route.fetch();
    return route.abort("connectionreset");
  });
  await openSignedIn(page, api, path);
  await link(page, project.name);
  await expect(page.getByRole("alert")).toContainText(
    `${project.name} changed meanwhile, so nothing was saved.`,
  );
  expect((await read()).linked).toBe(false);
  await link(page, project.name);
  await unlink(page, project.name);
  await expect(page.getByRole("alert")).toContainText(
    `It’s unclear whether ${project.name} was unlinked.`,
  );
  const { etag } = await read();
  const replayed = page.waitForResponse("**/api/v1/initiatives/*/outcomes/*");
  await page.getByRole("button", { name: "Try again" }).press("Enter");
  await replayed;
  expect(sent).toHaveLength(4);
  expect(sent[3]).toEqual(sent[2]);
  expect(await read()).toMatchObject({ linked: false, etag });
});

test("creates an initiative for a project without tasks", async ({ page }) => {
  const fixture = await projectWithTasks();
  const { api, tasks } = fixture;
  const home = await api.request(createOutcomeRoute, {
    body: { name: "Empty home", leadTeamId: tasks[0].task.projectId },
  });
  const unticked = await secondProject(fixture);
  const { project, task } = await secondProject(fixture);
  await openSignedIn(page, api, `/project/${home.id}`);
  await fillFields(page);
  const dialog = dialogOf(page);
  await expect(dialog).toContainText("No tasks yet.");
  const tick = (name: string, exact = true) =>
    dialog.getByRole("checkbox", { name, exact }).press("Space");
  await tick(unticked.project.name);
  await tick(project.name);
  await tick(unticked.task.identifier, false);
  await tick(task.identifier, false);
  await tick(unticked.project.name);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await save(page).press("Enter");
  await expect(count(page, "Remaining 1")).toBeVisible();
  await expect(projectsOf(page).getByRole("link")).toHaveText([
    "Empty home",
    project.name,
  ]);
});

test("withdraws and reinstates an initiative", async ({ page }) => {
  const { api, path } = await savedInitiative();
  await openSignedIn(page, api, path);
  const title = page.getByRole("heading", { name: "Open the pilot" });
  const listed = section(page).getByRole("link", { name: "Open the pilot" });
  const toProject = () =>
    page.getByRole("link", { name: "Customer portal" }).click();
  await page.getByRole("button", { name: "Withdraw" }).press("Enter");
  await expect(page.getByRole("alert")).toContainText("is withdrawn.");
  await expect(title).toBeFocused();
  await toProject();
  await expect(section(page)).toContainText("No initiatives yet.");
  await expect(listed).toBeHidden();
  await section(page).getByText("Withdrawn initiatives (1)").press("Enter");
  await listed.click();
  await page.getByRole("button", { name: "Reinstate" }).press("Enter");
  await expect(page.getByRole("button", { name: "Withdraw" })).toBeVisible();
  await expect(title).toBeFocused();
  await toProject();
  await expect(listed).toBeVisible();
  await expect(section(page).getByText("Withdrawn")).toHaveCount(0);
});

test("names the picks it leaves out before it saves", async ({ page }) => {
  const fixture = await projectWithTasks();
  const { api, me, path } = fixture;
  const team = await api.request(createProjectRoute, {
    body: { key: `O${uniqueSuffix().toUpperCase()}`, name: "Other" },
  });
  const { project } = await secondProject(fixture, team.id);
  await openSignedIn(page, api, path);
  await fillFields(page);
  const dialog = dialogOf(page);
  for (const name of [project.name, "Write copy", "Sign up"])
    await dialog.getByRole("checkbox", { name }).press("Space");
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: me.id },
  });
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText(project.name);
  await expect(alert).toContainText("Write copy");
  await save(page).press("Enter");
  await expect(alert).toContainText("Nothing is saved yet.");
  const params = { id: fixture.project.id };
  const listed = () => api.request(listInitiativesRoute, { params });
  expect((await listed()).data).toEqual([]);
  await save(page).press("Enter");
  await expect(count(page, "Remaining 1")).toBeVisible();
  expect((await listed()).data).toHaveLength(1);
});
