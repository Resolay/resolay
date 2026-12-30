import {
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  joinTeamRoute,
  listNotificationsRoute,
  listStatusesRoute,
  meRoute,
  type StatusType,
  setProjectMemberRoute,
  type Task,
  updateNotificationRoute,
  updateTaskRoute,
} from "@resolay/schema";
import {
  agentApi,
  changeCheckAnswered,
  nextChangeCheck,
  stopFollowingChanges,
} from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, serviceWorkers: "block" });

async function setUp(teamOf: "admin" | "reader" = "admin") {
  const { api, project: first } = await workspace();
  const tag = uniqueSuffix();
  const body = {
    key: `H${tag.toUpperCase()}`,
    name: `Harbor ${tag}`,
    visibility: "private" as const,
  };
  const outside = teamOf === "reader" && (await newReader(api, first));
  const lead = outside ? outside.api : api;
  const project = await lead.request(createProjectRoute, { body });
  const reader = outside || (await newReader(api, project));
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Juniper", handle: `juniper-${tag}` },
  });
  await lead.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const juniper = await agentApi(agent);
  const { data: statuses } = await lead.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const give = async (title: string, type: StatusType, fields: object = {}) => {
    const statusId = statuses.find((status) => status.type === type)?.id;
    const sent = { projectId: project.id, title, statusId, ...fields };
    return (await lead.request(createTaskRoute, { body: sent as never })).task;
  };
  const handBack = async (title: string, type: StatusType, note: string) => {
    const shared = { assigneeId: reader.user.id, delegateId: agent.id };
    const task = await give(title, type, shared);
    await juniper.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { delegateId: null, ...(note && { handoffNote: note }) },
    });
    return task;
  };
  const stored = async ({ identifier }: Task) => {
    const { assigneeId, delegateId } = await lead.request(getTaskRoute, {
      params: { ref: identifier },
      query: {},
    });
    return { assigneeId, delegateId };
  };
  return { api, project, reader, agent, juniper, give, handBack, stored };
}

const waitingGroup = (page: Page) =>
  page.getByRole("region", { name: "Waiting for you", exact: true });
const rowOf = (page: Page, { identifier }: Task) =>
  page.locator(`main a[data-row][href="/tasks/${identifier}"]`);
const dialogOf = (page: Page) =>
  page.getByRole("dialog", { name: "Delegate to…" });
const undoIn = (page: Page) =>
  page
    .getByRole("status")
    .filter({ hasText: /^Changed delegate of / })
    .getByRole("button", { name: "Undo" });

for (const width of [1280, 390])
  test(`tasks that an agent hands back wait in every open status with the note in one line, and a snoozed one comes last and is not counted at ${width} px`, async ({
    page,
  }) => {
    const { reader, agent, give, handBack } = await setUp();
    const question = "Ascending or descending? I stopped.";
    const backlog = await handBack(
      "Sort the export",
      "backlog",
      `**${question}**\n\nMore below.`,
    );
    const silent = await handBack("Mend the net", "started", "");
    const todo = await handBack("Count the buoys", "unstarted", "Twelve now.");
    const filed = await give("Paint the hull", "backlog", {
      assigneeId: reader.user.id,
    });
    await page.setViewportSize({ width, height: 844 });
    await openSignedIn(page, reader.api);
    const group = waitingGroup(page);
    const heading = group.getByRole("heading", { level: 2 });
    await expect(heading).toHaveText(/^Waiting for you3 · oldest /);
    const rows = group.locator("a[data-row]");
    await expect(rows).toContainText([backlog.title, silent.title, todo.title]);
    const line = rowOf(page, backlog).getByText(`· ${question}`);
    await expect(line).toBeVisible();
    await expect(line).toContainText("Juniper");
    await expect(rowOf(page, backlog)).toHaveAccessibleDescription(
      /Last hand-off by Juniper, .+ Ascending or descending\? I stopped\./,
    );
    await expect(page.getByText("More below.")).toHaveCount(0);
    await expect(rowOf(page, silent)).not.toContainText("Juniper");
    await expect(rowOf(page, todo)).toContainText("Twelve now.");
    await expect(rowOf(page, filed)).toHaveCount(1);
    await expect(rows).toHaveCount(3);

    const { data } = await reader.api.request(listNotificationsRoute, {
      query: {},
    });
    const now = new Date();
    const snooze = (task: Task, until: Date) =>
      reader.api.request(updateNotificationRoute, {
        params: {
          id: data.find((item) => item.task.id === task.id)?.id as never,
        },
        body: { snoozedUntilAt: until.toISOString() },
      });
    const [year, month, day] = [
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    ];
    await snooze(backlog, new Date(year, month, day + 1, 9));
    await page.reload();
    await expect(heading).toHaveText(/^Waiting for you2 · oldest /);
    await expect(rows).toContainText([silent.title, todo.title, backlog.title]);
    const last = group.getByRole("listitem").last();
    await expect(last.getByText("Snoozed until tomorrow")).toBeVisible();
    await expect(rows.last()).toHaveAccessibleDescription(
      /Snoozed until tomorrow/,
    );
    await expect(page.getByText(/^Snoozed until/)).toHaveCount(1);

    for (const task of [silent, todo])
      await snooze(task, new Date(year, month, day + 9, 9));
    await page.reload();
    await expect(heading).toHaveText("Waiting for you0");
    await expect(rows).toHaveCount(3);
    await expect(
      page.getByText(/^Snoozed until \D+ \d+(, \d{4})?$/),
    ).toHaveCount(2);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);

    const agentRead = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      (url) =>
        url.pathname === "/api/v1/agent-tasks" ||
        (url.pathname === "/api/v1/tasks" &&
          url.searchParams.get("holder") === agent.id),
      async (route) => {
        agentRead.resolve();
        await release.promise;
        await route.fallback();
      },
    );
    await page.clock.install();
    const following = changeCheckAnswered(page);
    await page.goto("/agents");
    await agentRead.promise;
    await expect(
      page.getByRole("link", { name: "Waiting for you · 0", exact: true }),
    ).toBeVisible();
    release.resolve();
    await following;
    await handBack("Tar the ropes", "backlog", "Black or brown?");
    await nextChangeCheck(page);
    await expect(
      page.getByRole("link", { name: /^Waiting for you · 1 · oldest/ }),
    ).toBeVisible();
  });

test("resolving a thread takes its mention from the task page, the start page and the Inbox count", async ({
  page,
}) => {
  const { reader, agent, juniper, give } = await setUp();
  const task = await give("Set the prices", "started", {
    assigneeId: reader.user.id,
    delegateId: agent.id,
  });
  await juniper.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: `@${reader.user.handle} euro or dollar?` },
  });
  await openSignedIn(page, reader.api);
  const mentions = page.getByRole("region", { name: "Mentions from agents" });
  await expect(mentions).toContainText("euro or dollar?");
  await stopFollowingChanges(page);
  await page.goto(`/tasks/${task.identifier}`);
  const box = page.getByRole("region", { name: "Mention from an agent" });
  await expect(box).toBeVisible();
  const inbox = page.getByRole("link", { name: /^Inbox/ });
  await expect(inbox).toHaveAccessibleName("Inbox 1 unread");
  await page
    .getByRole("button", { name: "Resolve thread", exact: true })
    .click();
  await expect(box).toHaveCount(0);
  await expect(inbox).toHaveAccessibleName("Inbox");
  await page.goto("/my-tasks/assigned");
  await expect(rowOf(page, task)).toBeVisible();
  await expect(mentions).toHaveCount(0);
});

const becomes = "You become the assignee";

test("a person who delegates tasks that nobody has becomes their assignee in the same write, and Undo takes both back", async ({
  page,
}) => {
  const { api, project, reader, agent, give, stored } = await setUp();
  const mine = reader.user.id;
  const free = { assigneeId: null, delegateId: null };
  const both = { assigneeId: mine, delegateId: agent.id };
  const first = await give("Check radar", "unstarted");
  const second = await give("Trim ballast", "unstarted");
  const owned = await give("Rig sail", "unstarted", {
    assigneeId: (await api.request(meRoute)).id,
  });
  const ownedBefore = await stored(owned);
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
  await expect(page.locator("main a[data-row]")).toHaveCount(3);
  const bodies: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") bodies.push(request.postDataJSON());
  });
  const dialog = dialogOf(page);
  const send = async () => {
    await expect(dialog.getByLabel("Hand-off note")).toBeVisible();
    await dialog.getByLabel("Delegate").selectOption(agent.id);
    await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  };

  await rowOf(page, first).focus();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("d");
  await expect(dialog.getByText(`${becomes} of 2 tasks.`)).toBeVisible();
  await dialog.getByLabel("Delegate").selectOption(mine);
  await expect(dialog.getByText(becomes)).toHaveCount(0);
  await send();
  await expect(undoIn(page)).toBeVisible();
  expect(bodies).toHaveLength(3);
  expect(bodies.filter(({ assigneeId }) => assigneeId === mine)).toHaveLength(
    2,
  );
  expect(await stored(first)).toEqual(both);
  expect(await stored(second)).toEqual(both);
  expect(await stored(owned)).toEqual({ ...ownedBefore, delegateId: agent.id });
  await undoIn(page).click();
  await expect.poll(() => stored(first)).toEqual(free);
  await expect.poll(() => stored(second)).toEqual(free);
  await expect.poll(() => stored(owned)).toEqual(ownedBefore);

  await page.reload();
  await rowOf(page, second).focus();
  await page.keyboard.press("d");
  await expect(dialog.getByText(`${becomes}.`, { exact: true })).toBeVisible();
  await send();
  await expect.poll(() => stored(second)).toEqual(both);
  await undoIn(page).click();
  await expect.poll(() => stored(second)).toEqual(free);

  await page.goto(`/tasks/${first.identifier}`);
  await page.getByRole("button", { name: "Delegate to…" }).click();
  await expect(dialog.getByText(`${becomes}.`, { exact: true })).toBeVisible();
  await send();
  await expect.poll(() => stored(first)).toEqual(both);
  expect(bodies.at(-1)).toEqual(both);
  await undoIn(page).click();
  await expect.poll(() => stored(first)).toEqual(free);
});

test("Give back to an agent on a task that nobody has makes the person its assignee, and Undo takes both back", async ({
  page,
}) => {
  const { reader, agent, juniper, give, stored } = await setUp();
  const task = await give("Check radar", "unstarted", { delegateId: agent.id });
  await juniper.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { delegateId: reader.user.id, handoffNote: "Which band?" },
  });
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Give back to Juniper…" }).click();
  const dialog = page.getByRole("dialog", { name: "Give back to Juniper…" });
  await expect(dialog.getByText(`${becomes}.`, { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Hand-off note")).toBeVisible();
  await dialog.getByRole("button", { name: "Give back" }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(() => stored(task))
    .toEqual({ assigneeId: reader.user.id, delegateId: agent.id });
  await undoIn(page).click();
  await expect
    .poll(() => stored(task))
    .toEqual({ assigneeId: null, delegateId: reader.user.id });
});

test("the dialog for several tasks counts only those of teams that accept the agent, and the tabs without the group do not read the Inbox", async ({
  page,
}) => {
  const { api, project, reader, agent, stored } = await setUp();
  const key = `Z${project.key}`;
  const other = await api.request(createProjectRoute, {
    body: { key, name: `Lagoon ${key}`, visibility: "private" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: other.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const create = async (projectId: typeof project.id) =>
    (
      await reader.api.request(createTaskRoute, {
        body: { projectId, title: "Check radar" },
      })
    ).task;
  const accepted = await create(project.id);
  const refused = await create(other.id);
  await openSignedIn(page, reader.api);
  const read: string[] = [];
  page.on("request", (request) => {
    if (!page.url().endsWith("/my-tasks/created")) return;
    if (request.url().includes("includeSnoozed")) read.push(request.url());
  });
  await page.goto("/my-tasks/created");
  await expect(page.locator("main a[data-row]")).toHaveCount(2);
  await rowOf(page, accepted).focus();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("d");
  const dialog = dialogOf(page);
  await expect(dialog.getByLabel("Hand-off note")).toBeVisible();
  expect(read).toEqual([]);
  await dialog.getByLabel("Delegate").selectOption(agent.id);
  await expect(dialog.getByText(`${becomes} of 1 task.`)).toBeVisible();
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect
    .poll(() => stored(accepted))
    .toEqual({ assigneeId: reader.user.id, delegateId: agent.id });
  const unchanged = await reader.api.request(getTaskRoute, {
    params: { ref: refused.identifier },
    query: {},
  });
  expect(unchanged).toMatchObject({ assigneeId: null, delegateId: null });
});

test("a workspace owner can delegate private tasks only after joining and becomes their assignee", async ({
  page,
}) => {
  const { api, project, agent, give, stored } = await setUp("reader");
  const first = await give("Check radar", "unstarted");
  const second = await give("Trim ballast", "unstarted");
  await openSignedIn(page, api, `/teams/${project.key}`);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await page.goto(`/tasks/${second.identifier}`);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await api.request(joinTeamRoute, { params: { key: project.key } });
  const assigneeId = (await api.request(meRoute)).id;
  const dialog = dialogOf(page);
  const send = async () => {
    await expect(dialog.getByLabel("Hand-off note")).toBeVisible();
    await dialog.getByLabel("Delegate").selectOption(agent.id);
    await expect(
      dialog.getByText(`${becomes}.`, { exact: true }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  };
  await page.goto(`/teams/${project.key}`);
  await rowOf(page, first).focus();
  await page.keyboard.press("d");
  await send();
  await page.goto(`/tasks/${second.identifier}`);
  await page.getByRole("button", { name: "Delegate to…" }).click();
  await send();
  for (const task of [first, second])
    await expect
      .poll(() => stored(task))
      .toEqual({ assigneeId, delegateId: agent.id });
});
