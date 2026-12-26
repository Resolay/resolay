import { randomBytes } from "node:crypto";
import {
  archiveTaskRoute,
  type CreateTask,
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listStatusesRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  type UpdateTask,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi } from "./api.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block", locale: "en-US" });

const lostNote =
  "You're offline. Your note may not have been sent. Your text is kept, and sending it again does not post it twice.";

async function seed() {
  const { api } = await workspace();
  const key = `A${randomBytes(3).toString("hex").toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Harbor ${key}` },
  });
  const reader = await newReader(api, team, "Mira Ito");
  const newAgent = async (displayName: string) => {
    const handle = `${displayName.toLowerCase()}-${randomBytes(3).toString("hex")}`;
    const agent = await api.request(createAgentRoute, {
      body: { handle, displayName },
    });
    await api.request(setProjectMemberRoute, {
      params: { key, actorId: agent.id },
      body: { role: "member" },
    });
    return { id: agent.id, api: await agentApi(agent) };
  };
  const agent = await newAgent("Cobalt");
  const newTask = async (body: Partial<CreateTask> = {}) => {
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        title: "Repair the north pier",
        assigneeId: reader.user.id,
        delegateId: agent.id,
        ...body,
      },
    });
    const params = { ref: task.identifier };
    return {
      ...task,
      change: (by: typeof api, body: UpdateTask) =>
        by.request(updateTaskRoute, { params, body }),
      stored: () => api.request(getTaskRoute, { params, query: {} }),
      timeline: async () =>
        (await api.request(getTaskTimelineRoute, { params })).data,
    };
  };
  const status = async (name: string) => {
    const { data } = await api.request(listStatusesRoute, { params: { key } });
    const found = data.find((each) => each.name === name);
    if (!found) throw new Error(`No status ${name}`);
    return found.id;
  };
  return { api, team, reader, agent, newAgent, newTask, status };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

async function open(page: Page, { reader }: Seeded, identifier: string) {
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${identifier}`);
  await expect(page.getByRole("region", { name: "Activity" })).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Description" }),
  ).toBeVisible();
}

const handed = (page: Page) =>
  page.getByRole("region", { name: /^Cobalt handed this to you / });
const dialog = (page: Page) =>
  page.getByRole("dialog", { name: "Give back to Cobalt…" });
const note = (page: Page) =>
  dialog(page).getByRole("textbox", { name: "Hand-off note" });
const giveBack = (page: Page) =>
  dialog(page).getByRole("button", { name: "Give back" });
const commentBox = (page: Page) =>
  page.getByRole("textbox", { name: "Comment", exact: true });
const hint = "Cobalt does not get this comment unless you mention it.";

for (const width of [1280, 390])
  test(`at ${width} px a returned task shows the note above the description, and Give back returns it with an answer`, async ({
    page,
  }) => {
    const seeded = await seed();
    const { agent, newTask, reader } = seeded;
    const task = await newTask();
    const lines = Array.from(
      { length: 12 },
      (_, line) => `Plank ${line + 1} is loose and has to be replaced.`,
    );
    await task.change(agent.api, {
      delegateId: null,
      handoffNote: [
        ...lines,
        "See [the plan](https://example.test/plan).",
      ].join("\n\n"),
    });
    await page.setViewportSize({ width, height: 844 });
    await open(page, seeded, task.identifier);

    await expect(handed(page)).toBeInViewport();
    const box = await handed(page).boundingBox();
    const description = await page
      .getByRole("textbox", { name: "Description" })
      .boundingBox();
    expect(box && description && box.y + box.height <= description.y).toBe(
      true,
    );
    const start = handed(page).getByText(/^Plank 1 is loose.*…/);
    await expect(start).toBeInViewport({ ratio: 1 });
    expect((await start.boundingBox())?.width).toBeGreaterThan(200);
    const plan = handed(page).getByRole("link", { name: "the plan" });
    await expect(plan).toBeHidden();
    await handed(page).locator("summary").focus();
    await page.keyboard.press("Tab");
    await expect(
      handed(page).getByRole("button", { name: "Give back to Cobalt…" }),
    ).toBeFocused();
    await handed(page).locator("summary").click();
    await expect(plan).toBeVisible();
    await expect(start).toBeHidden();
    await expectNoHorizontalScroll(page);
    await expect(commentBox(page)).toHaveAccessibleDescription(hint);
    await expect(page.getByText(hint)).toBeVisible();

    await handed(page)
      .getByRole("button", { name: "Give back to Cobalt…" })
      .click();
    await expect(note(page)).toBeVisible();
    await note(page).fill("Use the oak planks.");
    await giveBack(page).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(handed(page)).toHaveCount(0);
    await expect(page.getByText(hint)).toHaveCount(0);
    expect(await task.stored()).toMatchObject({
      assigneeId: reader.user.id,
      delegateId: agent.id,
    });
    const last = (await task.timeline()).at(-1);
    expect(last?.kind === "change" && last.handoff?.body).toBe(
      "Use the oak planks.",
    );
  });

test("an agent that is the assignee gets its task back only with a note", async ({
  page,
}) => {
  const seeded = await seed();
  const { agent, newTask, reader } = seeded;
  const task = await newTask({ assigneeId: agent.id, delegateId: null });
  await task.change(agent.api, { delegateId: reader.user.id });
  await open(page, seeded, task.identifier);
  await handed(page)
    .getByRole("button", { name: "Give back to Cobalt…" })
    .click();
  await expect(dialog(page)).toContainText("Write a note");
  await expect(giveBack(page)).toBeDisabled();
  await note(page).click();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.type("Use the oak planks.");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(dialog(page)).toHaveCount(0);
  expect(await task.stored()).toMatchObject({
    assigneeId: agent.id,
    delegateId: null,
  });
});

test("the box says when the agent can no longer take the task", async ({
  page,
}) => {
  const seeded = await seed();
  const { api, team, agent, newTask } = seeded;
  const task = await newTask();
  await task.change(agent.api, { delegateId: null, handoffNote: "Look." });
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
  });
  await open(page, seeded, task.identifier);
  await expect(handed(page)).toContainText(
    "Cobalt can no longer take this task.",
  );
  await expect(handed(page).getByRole("button")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Delegate to…" }),
  ).toBeVisible();
  await expect(page.getByText(hint)).toHaveCount(0);
});

test("the box goes when the task is closed, and does not come back when it is reopened", async ({
  page,
}) => {
  const seeded = await seed();
  const { agent, newTask, reader, status } = seeded;
  const task = await newTask({ statusId: await status("Todo") });
  await task.change(agent.api, { delegateId: null, handoffNote: "Look." });
  await open(page, seeded, task.identifier);
  await expect(handed(page)).toBeVisible();
  for (const name of ["Done", "Todo"]) {
    await task.change(reader.api, { statusId: await status(name) });
    await page.reload();
    await expect(
      page.getByRole("button", { name: `Status: ${name}` }),
    ).toBeVisible();
    await expect(
      page.getByRole("textbox", { name: "Description" }),
    ).toBeVisible();
    await expect(handed(page)).toHaveCount(0);
  }
});

test("Give back is in the command menu, goes on after someone changed the title, and is sent once when the answer was lost", async ({
  page,
  context,
}) => {
  const seeded = await seed();
  const { agent, api, newTask } = seeded;
  const task = await newTask();
  await task.change(agent.api, {
    delegateId: null,
    handoffNote: "Oak or pine?",
  });
  await open(page, seeded, task.identifier);
  await expect(handed(page)).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("give back");
  await page.getByRole("option", { name: "Give back to Cobalt…" }).click();
  await note(page).fill("Oak.");
  await task.change(api, { title: "Repair the south pier" });
  const sent: (string | undefined)[] = [];
  let lost = false;
  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    const request = route.request();
    if (request.method() !== "PATCH") return route.fallback();
    sent.push(request.headers()["idempotency-key"]);
    const answer = await fetchFromItsOwnAddress(route, context);
    if (answer.status() !== 200 || lost)
      return route.fulfill({ response: answer });
    lost = true;
    return route.abort();
  });
  await giveBack(page).click();
  await expect(dialog(page).getByRole("alert")).toHaveText(lostNote);
  await expect(note(page)).toHaveText("Oak.");
  await context.setOffline(true);
  await context.setOffline(false);
  await giveBack(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(sent).toHaveLength(3);
  expect(sent[1]).not.toBe(sent[0]);
  expect(sent[2]).toBe(sent[1]);
  const notes = (await task.timeline()).filter(
    (item) => item.kind === "change" && item.handoff?.body === "Oak.",
  );
  expect(notes).toHaveLength(1);
});

test("a task that left and came back while the note was written is not given back, and the note stays", async ({
  page,
}) => {
  const seeded = await seed();
  const { agent, api, newTask } = seeded;
  const task = await newTask();
  await task.change(agent.api, {
    delegateId: null,
    handoffNote: "Oak or pine?",
  });
  await open(page, seeded, task.identifier);
  await handed(page)
    .getByRole("button", { name: "Give back to Cobalt…" })
    .click();
  await note(page).fill("Oak.");
  await task.change(api, { delegateId: agent.id });
  await task.change(agent.api, { delegateId: null, handoffNote: "Done." });
  await giveBack(page).click();
  await expect(dialog(page).getByRole("alert")).toContainText(
    "your change was not saved",
  );
  await expect(note(page)).toHaveText("Oak.");
  expect((await task.stored()).delegateId).toBeNull();
});

for (const [how, change] of [
  ["closed", "Done"],
  ["archived", null],
] as const)
  test(`a task that is ${how} while the note is written cannot be given back, and the note stays`, async ({
    page,
  }) => {
    const seeded = await seed();
    const { agent, api, newTask, status } = seeded;
    const task = await newTask();
    await task.change(agent.api, { delegateId: null, handoffNote: "Look." });
    await open(page, seeded, task.identifier);
    await handed(page)
      .getByRole("button", { name: "Give back to Cobalt…" })
      .click();
    await note(page).fill("Oak.");
    if (change) await task.change(api, { statusId: await status(change) });
    else
      await api.request(archiveTaskRoute, { params: { ref: task.identifier } });
    await giveBack(page).click();
    await expect(dialog(page)).toHaveAccessibleDescription(
      "This task was closed or archived, so it cannot be given back. Your note is kept.",
    );
    await expect(giveBack(page)).toBeDisabled();
    await expect(note(page)).toHaveText("Oak.");
    expect((await task.stored()).delegateId).toBeNull();
  });

test("a kept note comes back for the same hand-off and not for the next agent", async ({
  page,
}) => {
  const seeded = await seed();
  const { agent, api, newAgent, newTask } = seeded;
  const task = await newTask();
  await task.change(agent.api, { delegateId: null, handoffNote: "Look." });
  await open(page, seeded, task.identifier);
  const start = handed(page).getByRole("button", {
    name: "Give back to Cobalt…",
  });
  await start.click();
  await note(page).fill("Only for Cobalt.");
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await page.reload();
  await start.click();
  await expect(note(page)).toHaveText("Only for Cobalt.");
  await dialog(page).getByRole("button", { name: "Cancel" }).click();

  const drift = await newAgent("Drift");
  await task.change(api, { delegateId: drift.id });
  await task.change(drift.api, { delegateId: null, handoffNote: "Done." });
  await page.reload();
  await page.getByRole("button", { name: "Give back to Drift…" }).click();
  const other = page.getByRole("dialog", { name: "Give back to Drift…" });
  await expect(
    other.getByRole("textbox", { name: "Hand-off note" }),
  ).toHaveText("");
});

test("the box is whole the first time the page shows, also when the note loads late", async ({
  page,
}) => {
  const seeded = await seed();
  const { agent, newTask, reader } = seeded;
  const task = await newTask();
  await task.change(agent.api, {
    delegateId: null,
    handoffNote: "Oak or pine?",
  });
  await signIn(page, reader.credentials);
  await page.addInitScript(() => {
    const seen: (number | null)[] = [];
    Object.assign(window, { boxHeights: seen });
    const look = () => {
      if (document.querySelector("main h1")) {
        const box = document.querySelector("main section[aria-labelledby]");
        const height = box?.getBoundingClientRect().height ?? null;
        if (seen.at(-1) !== height) seen.push(height);
      }
      requestAnimationFrame(look);
    };
    look();
  });
  const asked = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route(/\/assets\/markdown-view-/, async (route) => {
    asked.resolve();
    await held.promise;
    await route.fallback();
  });
  await page.goto(`/tasks/${task.identifier}`, { waitUntil: "commit" });
  await asked.promise;
  held.resolve();
  await expect(
    page.getByRole("textbox", { name: "Description" }),
  ).toBeVisible();
  await expect(handed(page)).toContainText("Oak or pine?");
  const heights = await page.evaluate<(number | null)[]>("window.boxHeights");
  expect(heights).toEqual([(await handed(page).boundingBox())?.height]);
});
