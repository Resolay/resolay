import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  getViewRoute,
  listStatusesRoute,
  listViewPreferencesRoute,
  problemMediaType,
  problemType,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { contrast } from "../src/color-contrast.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block", locale: "en-US" });

const hour = 60 * 60 * 1000;
const day = 24 * hour;

async function seed() {
  const { api } = await workspace();
  const tag = randomBytes(3).toString("hex");
  const key = `L${tag.toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Orchard ${key}` },
  });
  const mira = await newReader(api, team, "Mira Vane");
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Pruner", handle: `pruner-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key, actorId: agent.id },
    body: { role: "member" },
  });
  const { data } = await api.request(listStatusesRoute, { params: { key } });
  const status = (name: string) => {
    const found = data.find((each) => each.name === name);
    if (!found) throw new Error(`No status ${name}`);
    return found.id;
  };
  const task = async (title: string, body: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: {
          projectId: team.id,
          title,
          statusId: status("In Progress"),
          ...body,
        },
      })
    ).task;
  const change = ({ identifier }: Task, body: object) =>
    api.request(updateTaskRoute, { params: { ref: identifier }, body });
  return { api, key, team, mira, agent, status, task, change };
}

type Seed = Awaited<ReturnType<typeof seed>>;
type Holding = [hoursAgo: number, holderId: string | null, more?: object];

async function answerSpans(
  page: Page,
  held: { task: Task; holdings: Holding[] }[],
) {
  const now = Date.now() - 60_000;
  await page.route("**/api/v1/task-spans?*", async (route) => {
    const response = await route.fetch();
    const answer = await response.json();
    const at = (hours: number) => new Date(now - hours * hour).toISOString();
    for (const each of answer.data) {
      const known = held.find(({ task }) => task.id === each.taskId);
      if (!known) continue;
      each.spans = known.holdings.map(([hours, holderId, more], index) => {
        const next = known.holdings[index + 1];
        return {
          from: at(hours),
          to: next ? at(next[0]) : null,
          statusId: known.task.statusId,
          holderId,
          waiting: false,
          ...more,
        };
      });
    }
    await route.fulfill({ response, json: answer });
  });
}

const main = (page: Page) => page.getByRole("main");
const link = (page: Page, { identifier }: Task) =>
  main(page).getByRole("link", { name: identifier });
const item = (page: Page, task: Task) =>
  main(page)
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: task.identifier }) });
const layout = (page: Page, name: string) =>
  page
    .getByRole("group", { name: "Layout" })
    .getByRole("button", { name, exact: true });
const showTimeline = async (page: Page, key: string, search = "") => {
  await page.goto(`/teams/${key}${search}`);
  await layout(page, "Timeline").click();
};

const bars = (page: Page, task: Task) =>
  item(page, task).locator("[data-span]");

const longRow = ({ mira, agent, status }: Seed): Holding[] => [
  [10 * 24, null],
  [4.5 * 24, agent.id],
  [3 * 24, mira.user.id, { waiting: true }],
  [2 * 24, mira.user.id],
  [24, mira.user.id, { statusId: status("Done") }],
  [2, mira.user.id, { waiting: true }],
];

test("each kind of span has its own pattern with 3:1 against the row in both appearances, says who had the task, and the bars are hidden from screen readers", async ({
  page,
}) => {
  const seeded = await seed();
  const { key, mira, task } = seeded;
  const row = await task("Prune the pear trees", { assigneeId: mira.user.id });
  await answerSpans(page, [{ task: row, holdings: longRow(seeded) }]);
  await signIn(page, mira.credentials);
  await showTimeline(page, key);
  await expect(link(page, row)).toHaveAccessibleDescription(
    /With nobody over 2 days, then with Pruner 1 day, then waits for Mira Vane 1 day, then with Mira Vane 1 day, then closed 22 h, then waits for Mira Vane 2 h/,
  );
  const kindsShown = ["nobody", "agent", "waits", "person", "nobody", "waits"];
  await expect
    .poll(() =>
      bars(page, row).evaluateAll((all) =>
        all.map((bar) => (bar as HTMLElement).dataset.span),
      ),
    )
    .toEqual(kindsShown);
  await expect(bars(page, row).nth(0)).toHaveAttribute(
    "title",
    "With nobody over 2 days",
  );
  await expect(bars(page, row).nth(1)).toHaveAttribute(
    "title",
    /^With Pruner 1 day, from \w+day, /,
  );
  await expect(main(page).locator("a[aria-hidden]").first()).toHaveAttribute(
    "tabindex",
    "-1",
  );
  await expect(bars(page, row).first()).toBeVisible();
  expect(
    await bars(page, row).evaluateAll((all) =>
      all.every((bar) => bar.closest("[aria-hidden=true]") !== null),
    ),
  ).toBe(true);
  for (const name of [
    "With an agent",
    "With a person",
    "Waits for a person",
    "With nobody, or closed",
  ])
    await expect(main(page).getByText(name, { exact: true })).toBeVisible();
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const looks = await bars(page, row).evaluateAll((all) =>
      all.slice(0, 4).map((bar) => {
        const context = document.createElement("canvas").getContext("2d");
        if (!context) throw new Error("No canvas context");
        const hexOf = (colors: string[]) => {
          for (const color of colors) {
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
          }
          const [r = 0, g = 0, b = 0] = context.getImageData(0, 0, 1, 1).data;
          return `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
        };
        const behind = [];
        for (let at = bar.parentElement; at; at = at.parentElement)
          behind.unshift(getComputedStyle(at).backgroundColor);
        const style = getComputedStyle(bar);
        const shape = style.backgroundImage.replaceAll(style.color, "color");
        return {
          pattern: `${shape} ${style.backgroundSize}`,
          mark: hexOf([style.color]),
          behind: hexOf(behind),
        };
      }),
    );
    expect(new Set(looks.map(({ pattern }) => pattern)).size).toBe(4);
    for (const { mark, behind } of looks)
      expect(
        contrast(
          new Map([
            ["--mark", mark],
            ["--row", behind],
          ]),
          "--mark",
          "--row",
        ),
        `${mark} on ${behind}`,
      ).toBeGreaterThanOrEqual(3);
  }
});

test("at 390 px words for the two newest spans take the place of the bars, and screen readers still hear all of them", async ({
  page,
}) => {
  const seeded = await seed();
  const { key, mira, task } = seeded;
  const row = await task("Prune the pear trees", { assigneeId: mira.user.id });
  await answerSpans(page, [{ task: row, holdings: longRow(seeded) }]);
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, mira.credentials);
  await showTimeline(page, key);
  const words = "losed 22 h, then waits for Mira Vane 2 h";
  await expect(
    item(page, row).getByText(`C${words}`, { exact: true }),
  ).toBeVisible();
  await expect(bars(page, row)).toHaveCount(6);
  await expect(bars(page, row).filter({ visible: true })).toHaveCount(0);
  await expect(main(page).getByText("With an agent")).toBeHidden();
  await expect(link(page, row)).toHaveAccessibleDescription(
    new RegExp(`With nobody over 2 days, then with Pruner .*, then c${words}`),
  );
  await expectNoHorizontalScroll(page);
});

test("the last span grows without a request, and a task handed over while the timeline is open shows its new holder", async ({
  page,
}) => {
  const { key, mira, agent, task, change } = await seed();
  const row = await task("Prune the pear trees", { assigneeId: mira.user.id });
  await page.clock.install({ time: Date.now() + 2 * day + 60_000 });
  let asked = 0;
  page.on("request", (request) => {
    if (request.url().includes("/task-spans?")) asked += 1;
  });
  await signIn(page, mira.credentials);
  await showTimeline(page, key);
  const described = (words: RegExp) =>
    expect(link(page, row)).toHaveAccessibleDescription(words);
  await described(/ Waits for Mira Vane 2 days /);
  await page.clock.fastForward(5_000);
  await page.waitForLoadState("networkidle");
  await expect.poll(() => asked).toBeGreaterThan(0);
  const before = asked;
  await page.clock.fastForward(day);
  await described(/ Waits for Mira Vane 3 days /);
  expect(asked).toBe(before);
  await change(row, { delegateId: agent.id });
  await expect(async () => {
    await page.clock.fastForward(5_000);
    await described(/ Waits for Mira Vane .*, then with Pruner 3 days /);
  }).toPass();
  await expect(bars(page, row).last()).toHaveAttribute("data-span", "agent");
});

test("the keyboard alone opens the timeline, moves through its rows, changes a status, selects, changes the days and opens a task", async ({
  page,
}) => {
  const { key, mira, task } = await seed();
  const first = await task("Prune the pear trees", { priority: 1 });
  const second = await task("Order grafting knives", { priority: 2 });
  await signIn(page, mira.credentials);
  await page.goto(`/teams/${key}`);
  await layout(page, "List").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(layout(page, "Timeline")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(layout(page, "Timeline")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(bars(page, second)).toHaveCount(1);
  const days = page.getByRole("group", { name: "Time shown" });
  const month = days.getByRole("button", { name: "30 days" });
  await expect(async () => {
    await page.keyboard.press("Tab");
    await expect(month).toBeFocused({ timeout: 100 });
  }).toPass();
  await page.keyboard.press("Space");
  await expect(month).toHaveAttribute("aria-pressed", "true");
  await expect(bars(page, first)).toHaveCount(1);
  await page.keyboard.press("j");
  await expect(link(page, first)).toBeFocused();
  await page.keyboard.press("j");
  await expect(link(page, second)).toBeFocused();
  await page.keyboard.press("x");
  await expect(
    item(page, second).getByRole("checkbox", { includeHidden: true }),
  ).toBeChecked();
  await page.keyboard.press("Escape");
  await page.keyboard.press("s");
  await page
    .getByRole("menuitemradio", { name: "Done" })
    .or(page.getByRole("menuitem", { name: "Done" }))
    .press("Enter");
  await expect(
    main(page)
      .getByRole("region", { name: "Done" })
      .getByRole("link", { name: second.identifier }),
  ).toBeFocused();
  await expect(link(page, second)).toHaveAccessibleDescription(
    /, then closed under 1 min /,
  );
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: second.title })).toBeVisible();
});

test("the timeline is saved beside the layout before it, comes back after a reload, and an address that names a layout shows that one", async ({
  page,
}) => {
  const { key, mira, task } = await seed();
  await task("Prune the pear trees");
  await signIn(page, mira.credentials);
  await page.goto(`/teams/${key}`);
  await layout(page, "Board").click();
  await layout(page, "Timeline").click();
  await expect
    .poll(async () => {
      const { data } = await mira.api.request(listViewPreferencesRoute, {
        query: { viewType: "allTasks", project: key },
      });
      return data.map(({ preferences }) => preferences);
    })
    .toEqual([{ layout: "board", showTimeline: true }]);
  await page.reload();
  const pressed = (name: string) =>
    expect(layout(page, name)).toHaveAttribute("aria-pressed", "true");
  await pressed("Timeline");
  await expect(main(page).locator("[data-span]")).toHaveCount(1);
  await page.goto(`/teams/${key}?view=list`);
  await pressed("List");
  await expect(main(page).locator("[data-span]")).toHaveCount(0);
  await layout(page, "Board").click();
  await expect(page).not.toHaveURL(/view=/);
  await pressed("Board");
  await layout(page, "Timeline").click();
  await pressed("Timeline");
});

test("a saved view keeps the timeline for another person, asks for its own tasks, and is unchanged after a look at another layout", async ({
  page,
}) => {
  const { api, key, team, mira, task } = await seed();
  const kept = await task("Prune the pear trees", { priority: 1 });
  const left = await task("Order grafting knives", { priority: 3 });
  const reader = await newReader(api, team, "Tom Alder");
  const made = await mira.api.request(createViewRoute, {
    body: {
      teamId: team.id,
      name: "Urgent work",
      shared: true,
      filter: [{ field: "priority", operator: "is", values: ["1"] }],
    },
  });
  const path = `/teams/${key}/views/${made.id}`;
  await signIn(page, mira.credentials);
  await page.goto(path);
  await layout(page, "Timeline").click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const params = { id: made.id };
  await expect
    .poll(async () => (await api.request(getViewRoute, { params })).display)
    .toEqual({ ...made.display, showTimeline: true });
  const other = await page.context().browser()?.newContext({
    serviceWorkers: "block",
    locale: "en-US",
  });
  if (!other) throw new Error("No browser");
  const theirs = await other.newPage();
  await signIn(theirs, reader.credentials);
  const asked = theirs.waitForRequest(/task-spans/);
  await theirs.goto(path);
  await expect(bars(theirs, kept)).toHaveCount(1);
  expect(new URL((await asked).url()).searchParams.get("view")).toBe(made.id);
  await expect(link(theirs, left)).toHaveCount(0);
  const changed = theirs.getByText("Changed, not saved");
  await layout(theirs, "Board").click();
  await expect(changed).toBeVisible();
  await layout(theirs, "Timeline").click();
  await expect(bars(theirs, kept)).toHaveCount(1);
  await expect(changed).toHaveCount(0);
  await other.close();
});

test("50 tasks come first and the others on request, also those of a group that had none, and a filter reads on until it has its tasks", async ({
  page,
}) => {
  const { key, mira, status, task } = await seed();
  const last = { statusId: status("Todo") };
  await Promise.all(
    Array.from({ length: 51 }, (_, n) =>
      task(`Water tree ${n}`, { priority: 1 }),
    ),
  );
  const late = [
    await task("Sweep the barn", { ...last, priority: 3 }),
    await task("Lock the gate", { ...last, priority: 4 }),
  ];
  const requests: URL[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/task-spans?"))
      requests.push(new URL(request.url()));
  });
  await signIn(page, mira.credentials);
  await showTimeline(page, key);
  const group = (name: string, count: string) =>
    expect(
      main(page).getByRole("region", { name }).getByRole("heading"),
    ).toHaveText(`${name}${count}`);
  await group("In Progress", "50 of 51");
  await group("Todo", "0 of 2");
  await expect(main(page).getByText("50 of 53 tasks")).toBeVisible();
  expect(requests).toHaveLength(1);
  await page.getByRole("button", { name: "Show more" }).press("Enter");
  await group("In Progress", "51");
  await group("Todo", "2");
  for (const each of late) await expect(bars(page, each)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Show more" })).toHaveCount(0);
  expect(requests).toHaveLength(2);
  expect(requests[1]?.searchParams.get("cursor")).toBeTruthy();
  await expect(main(page).locator("[data-row]:focus")).toHaveCount(1);

  requests.length = 0;
  await page.goto(`/teams/${key}?priority=3,4`);
  for (const each of late) await expect(bars(page, each)).toHaveCount(1);
  expect(requests).toHaveLength(2);
  requests.length = 0;
  await page.goto(`/teams/${key}?priority=3`);
  await expect(main(page).locator("[data-row]")).toHaveCount(1);
  await expect(bars(page, late[0] as Task)).toHaveCount(1);
  expect(requests.map((url) => url.searchParams.get("priority"))).toEqual([
    "3",
  ]);
});

test("a refused and a failed request say so and can be tried again, also for the next page, which keeps the rows", async ({
  page,
}) => {
  const { key, mira, task } = await seed();
  await Promise.all(
    Array.from({ length: 51 }, (_, n) => task(`Water tree ${n}`)),
  );
  let answer: { status: number; detail: string } | null = null;
  await page.route("**/api/v1/task-spans?*", async (route) => {
    if (!answer) return route.fallback();
    const { status, detail } = answer;
    const slug = status === 400 ? "validation" : "internal";
    await route.fulfill({
      status,
      contentType: problemMediaType,
      json: { type: problemType(slug), title: "Refused", status, detail },
    });
  });
  await signIn(page, mira.credentials);
  await page.goto(`/teams/${key}`);
  const rows = main(page).locator("[data-row]");
  await expect(rows).toHaveCount(51);
  answer = { status: 400, detail: "Use a time in the last 90 days." };
  await layout(page, "Timeline").click();
  const alert = main(page).getByRole("alert");
  await expect(alert).toContainText("Use a time in the last 90 days.");
  await expect(rows).toHaveCount(0);
  answer = null;
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(rows).toHaveCount(50);
  answer = { status: 500, detail: "The server failed." };
  const more = page.getByRole("button", { name: "Show more" });
  await more.click();
  await expect(alert).toBeVisible({ timeout: 15_000 });
  await expect(rows).toHaveCount(50);
  answer = null;
  await more.click();
  await expect(rows).toHaveCount(51);
  await expect(alert).toHaveCount(0);
});

test("without a connection the timeline says that it needs one and offers the list", async ({
  page,
  context,
}) => {
  const { key, mira, task } = await seed();
  const row = await task("Prune the pear trees");
  await signIn(page, mira.credentials);
  await showTimeline(page, key);
  await expect(bars(page, row)).toHaveCount(1);
  await context.setOffline(true);
  await expect(
    main(page).getByText("The timeline needs a connection."),
  ).toBeVisible();
  await expect(link(page, row)).toHaveCount(0);
  await context.setOffline(false);
  await expect(bars(page, row)).toHaveCount(1);
  await context.setOffline(true);
  await page.getByRole("button", { name: "Show the list" }).click();
  await expect(link(page, row)).toBeVisible();
  await expect(layout(page, "List")).toHaveAttribute("aria-pressed", "true");
  await context.setOffline(false);
});
