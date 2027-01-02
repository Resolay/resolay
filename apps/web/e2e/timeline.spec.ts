import { randomUUID } from "node:crypto";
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
  updateProjectRoute,
  updateTaskRoute,
  updateUserRoute,
  updateViewRoute,
} from "@resolay/schema";
import { contrast } from "../src/color-contrast.ts";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import { nextChangeCheck, stopFollowingChanges, watchReads } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block", locale: "en-US" });

const hour = 60 * 60 * 1000;
const day = 24 * hour;

async function seed() {
  const { api } = await workspace();
  const tag = uniqueSuffix();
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
          statusType: "started",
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

function spanRequests(page: Page) {
  const requests: { ids: string[]; since: number; keys: string[] }[] = [];
  page.on("request", (request) => {
    if (!request.url().includes("/task-spans?")) return;
    const { searchParams } = new URL(request.url());
    requests.push({
      ids: searchParams.get("ids")?.split(",") ?? [],
      since: Date.parse(searchParams.get("since") ?? ""),
      keys: [...searchParams.keys()].sort(),
    });
  });
  return requests;
}

const longRow = ({ mira, agent }: Seed): Holding[] => [
  [10 * 24, null],
  [4.75 * 24, agent.id, { statusType: "backlog" }],
  [4.25 * 24, agent.id],
  [3 * 24, mira.user.id, { waiting: true }],
  [2 * 24, mira.user.id],
  [24, mira.user.id, { statusId: randomUUID(), statusType: "completed" }],
  [2, mira.user.id, { waiting: true }],
];

test("each kind of span has its own pattern with 3:1 against the row in both appearances and in forced colors, says who had the task, and the bars are hidden from screen readers", async ({
  page,
}) => {
  const seeded = await seed();
  const { key, mira, task } = seeded;
  const row = await task("Prune the pear trees", { assigneeId: mira.user.id });
  await answerSpans(page, [{ task: row, holdings: longRow(seeded) }]);
  await installApiSession(page, mira.api);
  await showTimeline(page, key);
  await expect(link(page, row)).toHaveAccessibleDescription(
    /Unassigned for more than 2 days, then not started \(With Pruner\) 12 h, then with Pruner 1 day, then waits for Mira Vane 1 day, then with Mira Vane 1 day, then closed 22 h, then waits for Mira Vane 2 h/,
  );
  const kindsShown = [
    "nobody",
    "nobody",
    "agent",
    "waits",
    "person",
    "nobody",
    "waits",
  ];
  await expect
    .poll(() =>
      bars(page, row).evaluateAll((all) =>
        all.map((bar) => (bar as HTMLElement).dataset.span),
      ),
    )
    .toEqual(kindsShown);
  await expect(bars(page, row).nth(0)).toHaveAttribute(
    "title",
    "Unassigned for more than 2 days",
  );
  await expect(bars(page, row).nth(2)).toHaveAttribute(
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
    "Unassigned, not started, or closed",
  ])
    await expect(main(page).getByText(name, { exact: true })).toBeVisible();
  for (const [colorScheme, forcedColors] of [
    ["light", "none"],
    ["dark", "none"],
    ["light", "active"],
    ["dark", "active"],
  ] as const) {
    await page.emulateMedia({ colorScheme, forcedColors });
    const looks = await bars(page, row).evaluateAll((all) =>
      all.slice(0, 5).map((bar) => {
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
    expect(new Set(looks.map(({ mark }) => mark)).size === 1).toBe(
      forcedColors === "active",
    );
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

test("all 20 timeline stays unfold in place with keyboard focus and are always shown at phone widths", async ({
  page,
}) => {
  const { key, team, mira, agent, task } = await seed();
  const row = await task("Prune the pear trees", { priority: 1 });
  const next = await task("Paint the gate", { priority: 2 });
  const holdings: Holding[] = [[10 * 24, null]];
  for (let stay = 1; stay < 20; stay++) {
    holdings.push(
      stay % 2
        ? [2 - stay / 120, agent.id]
        : [2 - stay / 120, mira.user.id, { waiting: true }],
    );
  }
  await answerSpans(page, [{ task: row, holdings }]);
  await page.emulateMedia({ colorScheme: "light" });
  await openSignedIn(page, mira.api);
  const words = [
    "Unassigned for more than 6 days",
    ...Array.from({ length: 18 }, (_, stay) =>
      stay % 2 ? "waits for Mira Vane under 1 min" : "with Pruner under 1 min",
    ),
    "with Pruner 1 h",
  ].join(", then ");
  const sequence = item(page, row).getByText(words, { exact: true });
  const height = () =>
    sequence.evaluate((element) => element.getBoundingClientRect().height);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/teams/${key}`);
  await expect(layout(page, "List")).toHaveAttribute("aria-pressed", "true");
  await layout(page, "Timeline").click();
  await expect(sequence).toBeVisible();
  await expect.poll(height).toBeGreaterThan(40);
  await expect(bars(page, row)).toHaveCount(20);
  await expect(bars(page, row).filter({ visible: true })).toHaveCount(0);
  await expectNoHorizontalScroll(page);

  for (const width of [1280, 1024]) {
    await resizeApp(page, { width, height: 800 });
    if (width === 1280) await layout(page, "Timeline").click();
    await layout(page, "Timeline").focus();
    await expect(sequence).toBeHidden();
    const [folded, title, bar] = await boxesOf(
      item(page, row),
      link(page, row),
      bars(page, row).last(),
    );
    await page.keyboard.press("j");
    await expect(link(page, row)).toBeFocused();
    await expect(sequence).toBeVisible();
    await expect(link(page, row)).toHaveAccessibleDescription(
      new RegExp(`${words}$`),
    );
    const [expanded, shown, mark, history] = await boxesOf(
      item(page, row),
      link(page, row),
      bars(page, row).last(),
      sequence,
    );
    expect(shown).toEqual(title);
    expect(mark).toEqual(bar);
    expect(history.y).toBeGreaterThanOrEqual(mark.y + mark.height);
    expect(expanded.y).toBe(folded.y);
    expect(expanded.height).toBeGreaterThan(folded.height);
    await expectNoHorizontalScroll(page);
    await page.keyboard.press("j");
    await expect(link(page, next)).toBeFocused();
    await expect(sequence).toBeHidden();
    await page.keyboard.press("k");
    await expect(link(page, row)).toBeFocused();
    await expect(sequence).toBeVisible();
  }
  for (const width of [640, 195]) {
    await resizeApp(page, { width, height: 800 });
    await layout(page, "Timeline").focus();
    await expect(sequence).toBeVisible();
    await expect.poll(height).toBeGreaterThan(40);
    await expectNoHorizontalScroll(page);
  }

  const saved = await mira.api.request(createViewRoute, {
    body: {
      teamId: team.id,
      name: "Orchard work",
      shared: true,
      display: { showTimeline: true, taskGrouping: "none" },
    },
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/teams/${key}/views/${saved.id}`);
  await expect(bars(page, row)).toHaveCount(20);
  await expect(sequence).toBeHidden();
  await page.keyboard.press("j");
  await expect(link(page, row)).toBeFocused();
  await expect(sequence).toBeVisible();
  await expectNoHorizontalScroll(page);
});

for (const target of ["checkbox", "title"] as const) {
  test(`a timeline ${target} click reaches the row below expanded words`, async ({
    page,
  }) => {
    const { key, mira, agent, task } = await seed();
    const first = await task("Prune the pear trees", { priority: 1 });
    const second = await task("Paint the gate", { priority: 2 });
    const third = await task("Sweep the barn", { priority: 3 });
    const holdings: Holding[] = Array.from({ length: 20 }, (_, stay) =>
      stay % 2
        ? [20 - stay, agent.id]
        : [20 - stay, mira.user.id, { waiting: true }],
    );
    await answerSpans(page, [{ task: first, holdings }]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await installApiSession(page, mira.api);
    await showTimeline(page, key);
    await expect(bars(page, first)).toHaveCount(20);
    await expect(bars(page, third)).toHaveCount(1);
    const checkbox = ({ identifier }: Task) =>
      page.getByRole("checkbox", { name: `Select ${identifier}` });
    const words = (row: Task) => item(page, row).locator("[id$=spans]");
    await page.keyboard.press("j");
    await expect(link(page, first)).toBeFocused();
    await expect(words(first)).toBeVisible();

    const hit = target === "checkbox" ? checkbox(second) : link(page, second);
    const box = await hit.boundingBox();
    if (!box) throw new Error("The second row has no click target");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await expect(hit).toBeFocused();
    await page.mouse.up();

    if (target === "title") {
      await expect(
        page.getByRole("heading", { name: second.title }),
      ).toBeVisible();
    } else {
      await expect(checkbox(second)).toBeChecked();
      await expect(words(first)).toBeHidden();
      await expect(words(second)).toBeHidden();
      await checkbox(third).click();
      await expect(checkbox(third)).toBeChecked();
      await expect(words(second)).toBeHidden();
      await expect(words(third)).toBeHidden();
    }
  });
}

test("a row with one span says its holder and time once at 390 px and to screen readers", async ({
  page,
}) => {
  const seeded = await seed();
  const { key, mira, status, task } = seeded;
  const held = await task("Prune the pear trees", { assigneeId: mira.user.id });
  const free = await task("Paint the gate");
  const closed = await task("Sweep the barn", {
    assigneeId: mira.user.id,
    statusId: status("Done"),
  });
  const done = { statusType: "completed" };
  await answerSpans(page, [
    { task: held, holdings: [[45 * 24, mira.user.id]] },
    { task: free, holdings: [[45 * 24, null]] },
    { task: closed, holdings: [[45 * 24, mira.user.id, done]] },
  ]);
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiSession(page, mira.api);
  await showTimeline(page, key);
  const lasting = "for more than 7 days";
  for (const [row, words, others] of [
    [held, `With Mira Vane ${lasting}`, []],
    [free, `Unassigned ${lasting}`, []],
    [closed, `Closed ${lasting}`, ["Mira Vane"]],
  ] as const) {
    await expect(
      item(page, row).getByText(words, { exact: true }),
    ).toBeVisible();
    const visible = item(page, row).getByText(/Mira Vane|Unassigned|days/);
    await expect(
      visible.filter({ visible: true }).filter({ hasNotText: row.title }),
    ).toHaveText([...others, words]);
    await expect(link(page, row)).toHaveAccessibleDescription(
      new RegExp(`${[words, ...others].join(" ")}$`),
    );
  }
});

test("at 768 px the controls stay whole in one row with a long team name, and the heading is shortened", async ({
  page,
}) => {
  const { api, key, mira, task } = await seed();
  await task("Paint the shed");
  const name = "Orchard and greenhouse care across every northern garden";
  await api.request(updateProjectRoute, { params: { key }, body: { name } });
  await openSignedIn(page, mira.api);
  await resizeApp(page, { width: 768, height: 900 });
  await showTimeline(page, key);
  await expectNoHorizontalScroll(page);
  const heading = page.getByRole("heading", { level: 1, name, exact: true });
  await expect(heading).toHaveAttribute("title", name);
  const placed = await heading.evaluate((h1) => {
    const header = h1.closest("header");
    const shapeOf = (element: Element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      const cut = element.scrollWidth > element.clientWidth;
      return { left, right, middle: (top + bottom) / 2, cut };
    };
    const row = [...(header?.querySelectorAll("h1, button") ?? [])];
    return row
      .filter((element) => element.closest("nav") === null)
      .map(shapeOf);
  });
  expect(placed).toHaveLength(8);
  expect(placed.map(({ cut }) => cut)).toEqual([true, ...Array(7).fill(false)]);
  const [title, ...rest] = placed;
  expect((title?.right ?? 0) - (title?.left ?? 0)).toBeGreaterThan(48);
  for (const [index, { left, middle }] of rest.entries()) {
    expect(left).toBeGreaterThanOrEqual(placed[index]?.right ?? 0);
    expect(Math.abs(middle - (title?.middle ?? 0))).toBeLessThanOrEqual(1);
  }
});

test("from 768 px on, the columns at the right are at least as wide as in the list, and at least two days stand on the axis besides Now", async ({
  page,
}) => {
  const { api, key, team, mira, agent, task } = await seed();
  const long = await newReader(api, team, "Alexandria Bartholomew Stone");
  const blocker = await task("Order new rope");
  const title =
    "Repair the long ladder behind the old cider press before anybody climbs it again";
  const all = [
    await task(title, {
      assigneeId: mira.user.id,
      delegateId: agent.id,
      dueOn: `${new Date().getUTCFullYear() + 1}-12-31`,
      blockedBy: [blocker.id],
    }),
    await task(title, { assigneeId: long.user.id, dueOn: "2020-12-31" }),
  ];
  await api.request(updateUserRoute, {
    params: { id: long.user.id },
    body: { deactivated: true },
  });
  await openSignedIn(page, mira.api);
  const columns = (row: Task) =>
    item(page, row).evaluate((li) => {
      const { right } = li.getBoundingClientRect();
      const parts = li.querySelectorAll(
        "[id$=holder], [id$=held], time, [title=Blocked]",
      );
      return [...parts].map((part) => {
        const box = part.getBoundingClientRect();
        return box.right > right ? -1 : Math.round(box.width);
      });
    });
  for (const width of [768, 1024, 1280, 1920]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/teams/${key}?view=list`);
    await expect(item(page, all[1] as Task)).toContainText("(suspended)");
    const listed = await Promise.all(all.map(columns));
    await layout(page, "Timeline").click();
    await expect(bars(page, all[0] as Task)).toHaveCount(1);
    const shown = await Promise.all(all.map(columns));
    for (const [n, widths] of listed.entries())
      for (const [at, listedWidth] of widths.entries())
        expect(shown[n]?.[at], `${width} px`).toBeGreaterThanOrEqual(
          listedWidth,
        );
    for (const days of ["7 days", "30 days"]) {
      await page.getByRole("button", { name: days }).click();
      const marks = main(page).locator("li[aria-hidden] span span");
      const boxes = await marks.evaluateAll((all) =>
        all
          .map((mark) => mark.getBoundingClientRect())
          .filter((box) => box.width > 0)
          .map(({ left, right }) => ({ left, right }))
          .sort((a, b) => a.left - b.left),
      );
      expect(boxes.length, `${days} at ${width} px`).toBeGreaterThan(2);
      for (const [n, { right }] of boxes.slice(0, -1).entries())
        expect(right).toBeLessThanOrEqual((boxes[n + 1]?.left ?? 0) + 0.5);
      const axis = await bars(page, all[0] as Task)
        .locator("..")
        .evaluate((links) => links.getBoundingClientRect().width);
      expect(axis).toBeGreaterThan(125);
    }
  }
});

test("from 768 px on, the rows and the days of the timeline end inside the list", async ({
  page,
}) => {
  const { key, mira, agent, task } = await seed();
  const title = "Repair the long ladder behind the old cider press";
  const row = await task(title, {
    assigneeId: mira.user.id,
    delegateId: agent.id,
    dueOn: "2020-12-31",
  });
  await openSignedIn(page, mira.api);
  await resizeApp(page, { width: 768, height: 800 });
  await showTimeline(page, key);
  await expect(bars(page, row)).toHaveCount(1);
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  const list = item(page, row).locator("..");
  const widths = Array.from({ length: 30 }, (_, step) => 790 + step * 20);
  for (const width of [768, 785, ...widths]) {
    await resizeApp(page, { width, height: 800 });
    const beyond = await list.evaluate((ul) => {
      const edge = ul.getBoundingClientRect().left + ul.clientLeft;
      const parts = ul.querySelectorAll(
        "li, li[aria-hidden] span, [id$=holder], [id$=held], time, [data-span]",
      );
      return [...parts]
        .map((part) => part.getBoundingClientRect())
        .filter((box) => box.width > 1)
        .map(({ right }) => right - edge - ul.clientWidth)
        .filter((over) => over > 0.5);
    });
    expect(beyond, `${width} px`).toEqual([]);
  }
});

test("the bars and the days of all groups stand below each other at 1280 px, also beside full and empty columns, and names shorten before the axis", async ({
  page,
}) => {
  const { key, mira, agent, status, task } = await seed();
  const blocker = await task("Order new rope", { statusId: status("Backlog") });
  const title =
    "Repair the long ladder behind the old cider press before anybody climbs it again";
  const full = await task(title, {
    assigneeId: mira.user.id,
    delegateId: agent.id,
    dueOn: `${new Date().getUTCFullYear() + 1}-12-31`,
    blockedBy: [blocker.id],
    pullRequests: [{ url: "https://github.com/example/orchard/pull/1" }],
  });
  const bare = await task("Paint the gate", { statusId: status("Todo") });
  const rows = [blocker, full, bare];
  await answerSpans(
    page,
    rows.map((task) => ({ task, holdings: [[45 * 24, null]] })),
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await installApiSession(page, mira.api);
  await showTimeline(page, key);
  const marks = main(page).locator("li[aria-hidden]");
  await expect(marks).toHaveCount(3);
  for (const grouping of ["Status", "Assignee"]) {
    if (grouping === "Assignee") {
      await page.getByRole("button", { name: "Display options" }).click();
      await page
        .getByRole("group", { name: "Grouping" })
        .getByRole("menuitemradio", { name: grouping })
        .click();
      await page.keyboard.press("Escape");
      await expect(marks).toHaveCount(2);
    }
    const edges = (
      await boxesOf(bars(page, blocker), bars(page, full), bars(page, bare))
    ).map(({ x, width }) => [Math.round(x), Math.round(x + width)]);
    expect(edges[1]).toEqual(edges[0]);
    expect(edges[2]).toEqual(edges[0]);
    const days = await marks.evaluateAll((all) =>
      all.map((group) =>
        [...group.querySelectorAll("span span")].map((mark) =>
          Math.round(mark.getBoundingClientRect().right),
        ),
      ),
    );
    for (const group of days) expect(group).toEqual(days[0]);
    expect(
      await item(page, full).evaluate((li) => {
        const axis = li.querySelector("a[aria-hidden]");
        const name = li.querySelector("[id$=holder] > :last-child");
        const title = li.querySelector("a[data-row]");
        if (!axis || !name || !title) throw new Error("The row is not whole");
        const start = axis.getBoundingClientRect().left;
        return {
          clear: [...li.querySelectorAll("[id$=held], time, [id$=holder]")]
            .map((part) => part.getBoundingClientRect())
            .every(
              ({ left, right }) =>
                right <= start && left >= title.getBoundingClientRect().right,
            ),
          named: name.getBoundingClientRect().width >= 24,
          titled: title.getBoundingClientRect().width >= 152,
        };
      }),
    ).toEqual({ clear: true, named: true, titled: true });
  }
});

test("Delegated to stands before the name as a whole or not at all, on the list and on the timeline", async ({
  page,
}) => {
  test.slow();
  const { api, key, mira, task } = await seed();
  const helper = await api.request(createAgentRoute, {
    body: {
      displayName: "Orchard Harvest Helper",
      handle: `helper-${uniqueSuffix()}`,
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key, actorId: helper.id },
    body: { role: "member" },
  });
  const row = await task("Repair the long ladder behind the cider press", {
    assigneeId: mira.user.id,
    delegateId: helper.id,
    dueOn: "2020-12-31",
  });
  await openSignedIn(page, mira.api);
  for (const name of ["List", "Timeline"]) {
    await page.goto(`/teams/${key}?view=list`);
    await layout(page, name).click();
    await expect(layout(page, name)).toHaveAttribute("aria-pressed", "true");
    const holder = item(page, row).locator("[id$=holder]");
    const seen = new Set<string>();
    for (let width = name === "List" ? 320 : 768; width <= 1400; width += 6) {
      await resizeApp(page, { width, height: 600 });
      seen.add(
        await holder.evaluate((box) => {
          const outer = box.getBoundingClientRect();
          const [words, , name] = [...box.children].map((part) =>
            part.getBoundingClientRect(),
          );
          if (!words || !name) return "missing";
          if (words.top >= outer.bottom - 1) return "none";
          const [text] = box.children;
          const whole =
            text !== undefined &&
            text.scrollWidth <= Math.ceil(words.width) &&
            words.left >= outer.left - 0.5 &&
            words.right <= name.left;
          return whole ? "whole" : "cut";
        }),
      );
    }
    expect([...seen].sort()).toEqual(["none", "whole"]);
  }
});

test("the last span grows without a request, and a task handed over while the timeline is open shows its new holder", async ({
  page,
}) => {
  const { key, mira, agent, task, change } = await seed();
  const row = await task("Prune the pear trees", { assigneeId: mira.user.id });
  await page.clock.install({ time: Date.now() + 2 * day + 60_000 });
  const requests = spanRequests(page);
  const spanReads = watchReads(
    page,
    (request) => new URL(request.url()).pathname === "/api/v1/task-spans",
  );
  const followAgain = await stopFollowingChanges(page);
  await installApiSession(page, mira.api);
  await showTimeline(page, key);
  const described = (words: RegExp) =>
    expect(link(page, row)).toHaveAccessibleDescription(words);
  await described(/ Waits for Mira Vane 2 days$/);
  await page.clock.fastForward(5_000);
  await expect.poll(() => requests.length).toBeGreaterThan(0);
  await spanReads.settled();
  const before = requests.length;
  await page.clock.fastForward(day);
  await described(/ Waits for Mira Vane 3 days$/);
  expect(requests).toHaveLength(before);
  await followAgain();
  await change(row, { delegateId: agent.id });
  await page.clock.fastForward(60_000);
  await described(/ Waits for Mira Vane .*, then with Pruner 3 days$/);
  await expect(bars(page, row).last()).toHaveAttribute("data-span", "agent");
});

test("the keyboard alone opens the timeline, moves through its rows, changes a status, selects, changes the days and opens a task", async ({
  page,
}) => {
  const { key, mira, task } = await seed();
  const first = await task("Prune the pear trees", { priority: 1 });
  const second = await task("Order grafting knives", { priority: 2 });
  await openSignedIn(page, mira.api, `/teams/${key}`);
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
  await moveFocusTo(page, "Tab", month);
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
  await openSignedIn(page, mira.api, `/teams/${key}`);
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
  await openSignedIn(page, mira.api, path);
  await layout(page, "Timeline").click();
  await page.getByRole("button", { name: "Display options" }).click();
  await page.getByRole("menuitem", { name: "Save for everyone" }).click();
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
  await stopFollowingChanges(theirs);
  await openSignedIn(theirs, reader.api);
  const requests = spanRequests(theirs);
  await theirs.goto(path);
  await expect(bars(theirs, kept)).toHaveCount(1);
  expect(requests.map(({ ids }) => ids)).toEqual([[kept.id]]);
  await expect(link(theirs, left)).toHaveCount(0);
  await layout(theirs, "Board").click();
  await expect(bars(theirs, kept)).toHaveCount(0);
  await layout(theirs, "Timeline").click();
  await expect(bars(theirs, kept)).toHaveCount(1);
  await theirs.getByRole("button", { name: "Display options" }).click();
  await expect(
    theirs.getByRole("menuitem", { name: "Reset to the view" }),
  ).toBeDisabled();
  expect((await api.request(getViewRoute, { params })).display).toEqual({
    ...made.display,
    showTimeline: true,
  });
  await other.close();
});

test("a saved view whose filter another person changes shows the tasks of the new filter with their bars", async ({
  page,
}) => {
  const { api, key, team, mira, task } = await seed();
  const urgent = await task("Prune the pear trees", { priority: 1 });
  const high = await task("Order grafting knives", { priority: 2 });
  const filterOf = (value: "1" | "2") => [
    { field: "priority" as const, operator: "is" as const, values: [value] },
  ];
  const made = await api.request(createViewRoute, {
    body: {
      teamId: team.id,
      name: "Urgent work",
      shared: true,
      filter: filterOf("1"),
      display: { showTimeline: true, taskGrouping: "none" },
    },
  });
  await page.clock.install({ time: Date.now() });
  await installApiSession(page, mira.api);
  await showTimeline(page, key);
  await expect(bars(page, high)).toHaveCount(1);
  await page
    .getByRole("list", { name: team.name, exact: true })
    .getByRole("link", { name: "Views", exact: true })
    .click();
  await main(page).getByRole("link", { name: "Urgent work" }).click();
  await expect(bars(page, urgent)).toHaveCount(1);
  await expect(link(page, high)).toHaveCount(0);
  await api.request(updateViewRoute, {
    params: { id: made.id },
    body: { filter: filterOf("2") },
  });
  await page.clock.fastForward(31_000);
  await expect(bars(page, high)).toHaveCount(1);
  await expect(link(page, urgent)).toHaveCount(0);
});

test("when another person removes the last hidden task from the filter, focus moves from Show more to the last row", async ({
  page,
}) => {
  test.slow();
  const { key, mira, status, task, change } = await seed();
  const dueOn = "2020-01-01";
  await Promise.all(
    Array.from({ length: 50 }, (_, n) =>
      task(`Water tree ${n}`, { dueOn, statusId: status("Todo") }),
    ),
  );
  const hidden = await task("Prune the pear trees", { dueOn });
  await installApiSession(page, mira.api);
  await showTimeline(page, key, "?due=overdue");
  const more = main(page).getByRole("button", { name: "Show more" });
  const rows = main(page).locator("a[data-row]");
  await expect(main(page).getByText("50 of 51 tasks")).toBeVisible();
  await expect(link(page, hidden)).toHaveCount(0);
  const focusMore = async () => {
    await expect(more).toBeVisible({ timeout: 20_000 });
    await more.focus();
    await expect(more).toBeFocused();
  };
  const removeHidden = async () => {
    await change(hidden, { dueOn: null });
    await expect(more).toHaveCount(0, { timeout: 20_000 });
  };

  await focusMore();
  await removeHidden();
  await expect(rows.last()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(rows.nth(-2)).toBeFocused();

  await change(hidden, { dueOn });
  await focusMore();
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(rows.last()).not.toBeInViewport();
  await expect(more).toBeFocused();
  await removeHidden();
  await expect(rows.last()).toBeFocused();
  await expect(rows.last()).not.toBeInViewport();
  expect(await page.evaluate(() => [scrollX, scrollY])).toEqual([0, 0]);

  await change(hidden, { dueOn });
  await focusMore();
  await rows.first().focus();
  await removeHidden();
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
});

test("50 of 120 rows ask once for their spans, also with a filter on due dates, and Show more asks for the next 50 and moves the focus there", async ({
  page,
}) => {
  test.slow();
  const { key, mira, status, task } = await seed();
  const make = (count: number, body: object) =>
    Promise.all(
      Array.from({ length: count }, (_, n) => task(`Water tree ${n}`, body)),
    );
  await make(58, { dueOn: "2020-01-01", statusId: status("Todo") });
  const [late] = await make(1, {
    dueOn: "2020-01-01",
  });
  await make(61, { statusId: status("Todo") });
  const requests = spanRequests(page);
  const rows = main(page).locator("[data-row]");
  const barsShown = main(page).locator("[data-span]");
  const group = (name: string, count: string) =>
    expect(
      main(page).getByRole("region", { name }).getByRole("heading"),
    ).toHaveText(`${name}${count}`);
  await stopFollowingChanges(page);
  await installApiSession(page, mira.api);
  await showTimeline(page, key);
  await group("Todo", "50 of 119");
  await group("In Progress", "0 of 1");
  await expect(barsShown).toHaveCount(50);
  await expect(main(page).getByText("50 of 120 tasks")).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.ids).toHaveLength(50);
  expect(requests[0]?.keys).toEqual(["ids", "since"]);

  requests.length = 0;
  await showTimeline(page, key, "?due=overdue");
  await group("Todo", "50 of 58");
  await expect(barsShown).toHaveCount(50);
  expect(requests).toHaveLength(1);
  const first = requests[0]?.ids ?? [];
  expect(
    await rows.evaluateAll((all) => all.map((row) => row.dataset.row)),
  ).toEqual(first);
  await page.getByRole("button", { name: "Show more" }).press("Enter");
  await expect(rows.nth(50)).toBeFocused();
  await expect(barsShown).toHaveCount(59);
  await group("Todo", "58");
  await expect(bars(page, late as Task)).toHaveCount(1);
  expect(requests).toHaveLength(2);
  expect(requests[1]?.ids).toHaveLength(9);
  expect(requests[1]?.ids.filter((id) => first.includes(id))).toEqual([]);
  await expect(page.getByRole("button", { name: "Show more" })).toHaveCount(0);
});

test("30 days asks for 30 days on the clock of the bars, so that a span cut at the start says for more than and names no start", async ({
  page,
}) => {
  const { key, mira, agent, task } = await seed();
  const row = await task("Prune the pear trees", { assigneeId: mira.user.id });
  const now = Date.now();
  await page.clock.setFixedTime(now);
  const passed = new Date(now - 10 * day - hour).toISOString();
  await page.route("**/api/v1/task-spans?*", async (route) => {
    const response = await route.fetch();
    const answer = await response.json();
    const since = new URL(route.request().url()).searchParams.get("since");
    const last = { ...answer.data[0].spans.at(-1), waiting: false };
    answer.data[0].spans =
      String(since) < passed
        ? [
            { ...last, from: since, to: passed },
            { ...last, from: passed, holderId: agent.id },
          ]
        : [{ ...last, from: since, holderId: agent.id }];
    await route.fulfill({ response, json: answer });
  });
  const requests = spanRequests(page);
  await stopFollowingChanges(page);
  await installApiSession(page, mira.api);
  await showTimeline(page, key);
  const titles = (expected: (string | RegExp)[]) =>
    Promise.all(
      expected.map((title, n) =>
        expect(bars(page, row).nth(n)).toHaveAttribute("title", title),
      ),
    );
  await titles(["With Pruner for more than 7 days"]);
  await page.getByRole("button", { name: "30 days" }).click();
  await titles([
    "With Mira Vane for more than 19 days",
    /^With Pruner 10 days, from /,
  ]);
  expect(requests).toHaveLength(2);
  for (const [n, days] of [7, 30].entries()) {
    const since = requests[n]?.since ?? 0;
    expect(since % 10_000).toBe(0);
    expect(Math.abs(now - days * day - since)).toBeLessThan(60_000);
  }
});

test("two selected tasks that move behind the first 50 with a new priority stay selected and shown, also after a change of the days", async ({
  page,
}) => {
  const { key, mira, task } = await seed();
  await Promise.all(
    Array.from({ length: 51 }, (_, n) =>
      task(`Water tree ${n}`, { priority: 2 }),
    ),
  );
  const urgent = [
    await task("Prune the pear trees", { priority: 1 }),
    await task("Order grafting knives", { priority: 1 }),
  ];
  await installApiSession(page, mira.api);
  await showTimeline(page, key);
  const rows = main(page).locator("[data-row]");
  const picked = main(page).locator("li[data-selected]");
  await expect(rows).toHaveCount(50);
  for (const each of urgent) {
    await link(page, each).focus();
    await page.keyboard.press("x");
  }
  await expect(picked).toHaveCount(2);
  await page.keyboard.press("p");
  await page.getByRole("menuitem", { name: "Low" }).press("Enter");
  await expect(rows).toHaveCount(52);
  await expect(main(page).getByText("52 of 53 tasks")).toBeVisible();
  await page.getByRole("button", { name: "30 days" }).click();
  for (const each of urgent) {
    await expect(bars(page, each)).toHaveCount(1);
    await expect(item(page, each)).toHaveAttribute("data-selected", "true");
  }
  await expect(picked).toHaveCount(2);
  await link(page, urgent[0] as Task).focus();
  await page.keyboard.press("ControlOrMeta+a");
  await expect(picked).toHaveCount(52);
  await page.keyboard.press("Escape");
  await expect(rows).toHaveCount(50);
});

test("when the spans cannot be read, the rows and the bars that are there stay, and a line says so and reads them again", async ({
  page,
}) => {
  const { key, mira, task, change } = await seed();
  const row = await task("Prune the pear trees");
  await task("Order grafting knives");
  let refusedUntil = 1;
  await page.route("**/api/v1/task-spans?*", async (route) => {
    const retried = await page.locator("body").getAttribute("data-span-retry");
    if (retried === String(refusedUntil)) return route.fallback();
    await route.fulfill({
      status: 400,
      contentType: problemMediaType,
      json: {
        type: problemType("validation"),
        title: "Refused",
        status: 400,
        detail: "Use a time in the last 90 days.",
      },
    });
  });
  await page.clock.install();
  await installApiSession(page, mira.api);
  await showTimeline(page, key);
  const rows = main(page).locator("[data-row]");
  const barsShown = main(page).locator("[data-span]");
  const alert = main(page).getByRole("alert");
  await expect(alert).toHaveText(
    "The times could not be read. Use a time in the last 90 days.",
  );
  await expect(rows).toHaveCount(2);
  await expect(barsShown).toHaveCount(0);
  const again = main(page).getByRole("button", { name: "Try again" });
  const retry = async () => {
    await page.evaluate((attempt) => {
      document.addEventListener(
        "click",
        () => {
          document.body.dataset.spanRetry = String(attempt);
        },
        { capture: true, once: true },
      );
    }, refusedUntil);
    await again.click();
  };
  await retry();
  await expect(barsShown).toHaveCount(2);
  await expect(alert).toHaveCount(0);
  refusedUntil += 1;
  await change(row, { assigneeId: mira.user.id });
  await nextChangeCheck(page);
  await expect(alert).toBeVisible({ timeout: 20_000 });
  await expect(barsShown).toHaveCount(2);
  await retry();
  await expect(bars(page, row).last()).toHaveAttribute("data-span", "waits");
  await expect(alert).toHaveCount(0);
});

test("without a connection the timeline says that it needs one and offers the list", async ({
  page,
  context,
}) => {
  const { key, mira, task } = await seed();
  const row = await task("Prune the pear trees");
  await installApiSession(page, mira.api);
  await showTimeline(page, key);
  await expect(bars(page, row)).toHaveCount(1);
  await setWorkerOffline(context, true);
  await expect(
    main(page).getByText("The timeline needs a connection."),
  ).toBeVisible();
  await expect(link(page, row)).toHaveCount(0);
  await setWorkerOffline(context, false);
  await expect(bars(page, row)).toHaveCount(1);
  await setWorkerOffline(context, true);
  await page.getByRole("button", { name: "Show the list" }).click();
  await expect(link(page, row)).toBeVisible();
  await expect(layout(page, "List")).toHaveAttribute("aria-pressed", "true");
  await setWorkerOffline(context, false);
});
