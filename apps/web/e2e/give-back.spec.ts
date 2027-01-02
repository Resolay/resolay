import {
  archiveTaskRoute,
  type CommentId,
  type CreateTask,
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  deleteCommentRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listStatusesRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  type UpdateTask,
  updateTaskRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { agentApi } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block", locale: "en-US" });

async function seed() {
  const { api } = await workspace();
  const key = `A${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Harbor ${key}` },
  });
  const reader = await newReader(api, team, "Mira Ito");
  const newAgent = async (displayName: string) => {
    const handle = `${displayName.toLowerCase()}-${uniqueSuffix()}`;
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
      change: (by: Client, body: UpdateTask) =>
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
  await openSignedIn(page, reader.api, `/tasks/${identifier}`);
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
const over =
  "This task was closed, archived or handed on, so you cannot give it back. Your note is not kept when you close this.";
const refused = "your change was not saved";

async function holdWrite(page: Page, identifier: string) {
  const asked = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route(`**/api/v1/tasks/${identifier}`, async (route) => {
    if (route.request().method() === "PATCH") {
      asked.resolve();
      await held.promise;
    }
    await route.fallback();
  });
  return { asked: asked.promise, release: () => held.resolve() };
}
const keptDrafts = (page: Page) =>
  page.evaluate(() => sessionStorage.getItem("resolay-comment-drafts") ?? "");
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
    const [box, description] = await boxesOf(
      handed(page),
      page.getByRole("textbox", { name: "Description" }),
    );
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

test("a task delegated at creation can be given back", async ({ page }) => {
  const seeded = await seed();
  const { agent, reader, team, api } = seeded;
  const { task } = await agent.api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Repair the south pier",
      assigneeId: agent.id,
      delegateId: reader.user.id,
      handoffNote: "Check the planks.",
    },
  });
  await open(page, seeded, task.identifier);
  await expect(handed(page)).toContainText("Check the planks.");
  await handed(page)
    .getByRole("button", { name: "Give back to Cobalt…" })
    .click();
  await note(page).fill("Use oak.");
  await giveBack(page).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect
    .poll(async () =>
      api.request(getTaskRoute, {
        params: { ref: task.identifier },
        query: {},
      }),
    )
    .toMatchObject({
      assigneeId: agent.id,
      delegateId: null,
      holderId: agent.id,
    });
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
  await expect(dialog(page)).toContainText("Add a note to notify them.");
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
  const sent: { key: string | undefined; version: string | undefined }[] = [];
  let lost = false;
  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    const request = route.request();
    if (request.method() !== "PATCH") return route.fallback();
    const { "idempotency-key": key, "if-match": version } = request.headers();
    sent.push({ key, version });
    const answer = await fetchFromItsOwnAddress(route, context);
    if (answer.status() !== 200 || lost)
      return route.fulfill({ response: answer });
    lost = true;
    return route.abort();
  });
  await giveBack(page).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(() => sent).toHaveLength(3);
  expect(sent[1]?.version).not.toBe(sent[0]?.version);
  expect(sent[2]).toEqual(sent[1]);
  await expect(page.getByRole("region", { name: "Unsent note" })).toHaveCount(
    0,
  );
  const notes = (await task.timeline()).filter(
    (item) => item.kind === "change" && item.handoff?.body === "Oak.",
  );
  expect(notes).toHaveLength(1);
});

test("a task that the same agent hands back a second time while the note is written is not given back, and the next note starts empty", async ({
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
  await expect(dialog(page)).toHaveAccessibleDescription(over);
  await expect(giveBack(page)).toBeDisabled();
  await expect(note(page)).toHaveText("Oak.");
  expect((await task.stored()).delegateId).toBeNull();
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(handed(page)).toContainText("Done.");
  expect(await keptDrafts(page)).not.toContain("Oak.");
  await handed(page)
    .getByRole("button", { name: "Give back to Cobalt…" })
    .click();
  await expect(note(page)).toHaveText("");
  await note(page).fill("Pine.");
  await giveBack(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect((await task.stored()).delegateId).toBe(agent.id);
});

for (const [how, change] of [
  ["closed", "Done"],
  ["archived", null],
] as const)
  test(`a task that is ${how} while the note is written cannot be given back, and the dialog says that the note goes`, {
    tag: how === "archived" ? "@full" : [],
  }, async ({ page }) => {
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
    await expect(dialog(page)).toHaveAccessibleDescription(over);
    await expect(giveBack(page)).toBeDisabled();
    await expect(note(page)).toHaveText("Oak.");
    expect((await task.stored()).delegateId).toBeNull();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    expect(await keptDrafts(page)).not.toContain("Oak.");
  });

for (const [name, press] of [
  ["Give back to Cobalt…", "Give back"],
  ["Delegate to…", "Delegate"],
  ["Take back", "Take back"],
] as const)
  test(`the note of ${name} cannot be changed while it is sent`, {
    tag: press === "Give back" ? [] : "@full",
  }, async ({ page }) => {
    const seeded = await seed();
    const { agent, newTask } = seeded;
    const task = await newTask();
    if (press !== "Take back")
      await task.change(agent.api, { delegateId: null, handoffNote: "Look." });
    await open(page, seeded, task.identifier);
    await page.getByRole("button", { name }).click();
    const form = page.getByRole("dialog", { name });
    const text = form.getByRole("textbox", { name: "Hand-off note" });
    if (press === "Delegate")
      await form.getByLabel("Delegate").selectOption(agent.id);
    await text.fill("Oak.");
    const write = await holdWrite(page, task.identifier);
    await text.press("ControlOrMeta+Enter");
    await write.asked;
    await expect(text).toHaveAttribute("contenteditable", "false");
    await text.focus();
    await page.keyboard.type(" Only the north pier.");
    await expect(text).toHaveText("Oak.");
    write.release();
    await expect(form).toHaveCount(0);
    const last = (await task.timeline()).at(-1);
    expect(last?.kind === "change" && last.handoff?.body).toBe("Oak.");
    expect(await keptDrafts(page)).toBe("");
  });

for (const name of ["Delegate to…", "Take back"])
  test(`${name} does not replace what somebody else chose in between`, async ({
    page,
  }) => {
    const seeded = await seed();
    const { api, newAgent, newTask } = seeded;
    const drift = await newAgent("Drift");
    const other = (await newAgent("Ember")).id;
    const task = await newTask();
    await open(page, seeded, task.identifier);
    const form = page.getByRole("dialog", { name });
    const text = form.getByRole("textbox", { name: "Hand-off note" });
    const send = form.getByRole("button", { name: /^(Delegate|Take back)$/ });
    await page.getByRole("button", { name }).click();
    if (name === "Delegate to…")
      await form.getByLabel("Delegate").selectOption(drift.id);
    await text.fill("Oak.");
    await task.change(api, { delegateId: other });
    for (const _ of ["first", "again"]) {
      const answer = page.waitForResponse(
        (each) => each.request().method() === "PATCH",
      );
      await send.click();
      expect((await answer).status()).toBe(412);
      await expect(send).toBeEnabled();
      await expect(form.getByRole("alert")).toContainText(refused);
    }
    await expect(text).toHaveText("Oak.");
    expect((await task.stored()).delegateId).toBe(other);
    await form.getByRole("button", { name: "Cancel" }).click();
    await expect(form).toHaveCount(0);
    await page.getByRole("button", { name }).click();
    await expect(text).toHaveText("Oak.");
    await send.click();
    await expect(form).toHaveCount(0);
    expect((await task.stored()).delegateId).toBe(
      name === "Take back" ? null : drift.id,
    );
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
  await openSignedIn(page, reader.api);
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
  await expect(page.getByRole("link", { name: "Inbox" })).toBeVisible();
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        let frames = 30;
        const next = () => (frames-- ? requestAnimationFrame(next) : done());
        next();
      }),
  );
  expect(await page.evaluate("window.boxHeights")).toEqual([]);
  held.resolve();
  await expect(
    page.getByRole("textbox", { name: "Description" }),
  ).toBeVisible();
  await expect(handed(page)).toContainText("Oak or pine?");
  await expect.poll(() => page.evaluate("window.boxHeights.length")).toBe(1);
  const { seen, height } = await handed(page).evaluate((box) => ({
    seen: (window as Window & { boxHeights?: (number | null)[] }).boxHeights,
    height: box.getBoundingClientRect().height,
  }));
  expect(seen).toEqual([height]);
});

test("a deleted note does not wait for the Markdown file, and a file that cannot be read leaves the note as plain text", async ({
  page,
}) => {
  const seeded = await seed();
  const { agent, newTask, reader } = seeded;
  const [kept, deleted] = [await newTask(), await newTask()];
  for (const task of [kept, deleted])
    await task.change(agent.api, {
      delegateId: null,
      handoffNote: "**Oak** or pine?",
    });
  const last = (await deleted.timeline()).at(-1);
  const id = (last?.kind === "change" && last.handoff?.id) as CommentId;
  await agent.api.request(deleteCommentRoute, { params: { id } });
  await openSignedIn(page, reader.api);
  const held = Promise.withResolvers<void>();
  await page.route(/\/assets\/markdown-view-/, async (route) => {
    await held.promise;
    await route.abort();
  });
  await page.goto(`/tasks/${deleted.identifier}`);
  await expect(handed(page)).toContainText("The note was deleted.");
  held.resolve();
  await page.goto(`/tasks/${kept.identifier}`);
  await expect(handed(page)).toContainText("**Oak** or pine?");
  await expect(page.getByRole("region", { name: "Activity" })).toContainText(
    "**Oak** or pine?",
  );
});

test("one answer waits per hand-back until it is discarded", async ({
  page,
  context,
}) => {
  const seeded = await seed();
  const { agent, newTask } = seeded;
  const task = await newTask();
  await task.change(agent.api, { delegateId: null, handoffNote: "Look." });
  await open(page, seeded, task.identifier);
  const name = "Give back to Cobalt…";
  const start = handed(page).getByRole("button", { name });
  await start.click();
  await note(page).fill("Oak.");
  await setWorkerOffline(context, true);
  await giveBack(page).click();
  const waiting = page.getByRole("region", { name: "Unsent note" });
  await expect(waiting).toContainText("Oak.");
  await expect(start).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("give back");
  await expect(page.getByRole("option", { name })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.route(`**/api/v1/tasks/${task.identifier}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 403 })
      : route.fallback(),
  );
  await setWorkerOffline(context, false);
  await expect(waiting.getByRole("alert")).toBeVisible();
  await expect(start).toHaveCount(0);
  await waiting.getByRole("button", { name: "Discard" }).click();
  await expect(start).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("give back");
  await page.getByRole("option", { name }).click();
  await expect(note(page)).toHaveText("");
});
