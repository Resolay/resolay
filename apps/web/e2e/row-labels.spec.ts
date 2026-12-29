import {
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function seed() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `L${suffix}`, name: `Labels ${suffix}` },
  });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const backlog = statuses.find((s) => s.type === "backlog") ?? statuses[0];
  if (!backlog) throw new Error("Missing backlog status");
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Replay ${suffix}`, leadTeamId: team.id },
  });
  const makeLabel = (name: string, color: string) =>
    api.request(createLabelRoute, {
      body: { projectId: team.id, name, color },
    });
  const bug = await makeLabel("bug", "#d93025");
  const security = await makeLabel("security", "#9334e6");
  const frontend = await makeLabel("frontend", "#1a73e8");
  const perf = await makeLabel("performance", "#e37400");
  const docs = await makeLabel("documentation", "#188038");

  const makeTask = async (title: string, labelIds: string[] = []) =>
    (
      await api.request(createTaskRoute, {
        body: {
          projectId: team.id,
          outcomeId: outcome.id,
          statusId: backlog.id,
          title,
          labelIds,
          dueOn: "2027-01-15",
        },
      })
    ).task;

  const longTitle =
    "Emit audit log entry when an admin triggers webhook event replay " +
    "so support can trace the original delivery, identify the administrator who requested the replay, " +
    "and explain the delivery result to the team responsible for the integration";
  const oneBugShort = await makeTask("Fix bug", [bug.id]);
  const oneBugLong = await makeTask(longTitle, [bug.id]);
  const oneSecLong = await makeTask(longTitle, [security.id]);
  const fiveShort = await makeTask("Five labels", [
    bug.id,
    security.id,
    frontend.id,
    perf.id,
    docs.id,
  ]);
  const fiveLong = await makeTask(longTitle, [
    bug.id,
    security.id,
    frontend.id,
    perf.id,
    docs.id,
  ]);
  return {
    api,
    team,
    outcome,
    tasks: {
      oneBugShort,
      oneBugLong,
      oneSecLong,
      fiveShort,
      fiveLong,
    },
  };
}

async function chipFits(page: Page, identifier: string, label: string) {
  return page.evaluate(
    ({ identifier, label }) => {
      const row = Array.from(
        document.querySelectorAll<HTMLLIElement>("[data-task-rows] li"),
      ).find(
        (li) =>
          li.querySelector("[id$=identifier]")?.textContent?.trim() ===
          identifier,
      );
      const chip = row?.querySelector<HTMLElement>(
        `[id$=labels] [title="${label}"]`,
      );
      const text = chip?.firstChild;
      if (!chip || !text) return { ok: false, boxW: 0, textW: 0 };
      const style = getComputedStyle(chip);
      const range = document.createRange();
      range.selectNodeContents(text);
      const textW = range.getBoundingClientRect().width;
      const boxW =
        chip.getBoundingClientRect().width -
        Number.parseFloat(style.borderLeftWidth) -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight);
      return { ok: boxW >= textW - 0.01, boxW, textW };
    },
    { identifier, label },
  );
}

async function titleFit(page: Page, identifier: string) {
  return page.evaluate((identifier) => {
    const row = Array.from(
      document.querySelectorAll<HTMLLIElement>("[data-task-rows] li"),
    ).find(
      (li) =>
        li.querySelector("[id$=identifier]")?.textContent?.trim() ===
        identifier,
    );
    const title = row?.querySelector<HTMLElement>("[id$=title]");
    if (!title?.firstChild) return null;
    const prefix = document.createRange();
    prefix.setStart(title.firstChild, 0);
    prefix.setEnd(title.firstChild, "Emit audit log".length);
    return {
      truncated: title.scrollWidth > title.clientWidth,
      prefixFits: title.clientWidth >= prefix.getBoundingClientRect().width,
    };
  }, identifier);
}

test("short labels stay whole while long titles truncate at 1440 px", async ({
  page,
}) => {
  const { api, team, outcome, tasks } = await seed();
  await openSignedIn(page, api);
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const path of [`/project/${outcome.id}`, `/teams/${team.key}`]) {
    await page.goto(path);
    await expect(
      page.getByRole("link", { name: tasks.fiveLong.identifier }),
    ).toBeVisible();
    for (const [task, labels] of [
      [tasks.oneBugShort, ["bug"]],
      [tasks.oneBugLong, ["bug"]],
      [tasks.oneSecLong, ["security"]],
      [tasks.fiveShort, ["bug", "security"]],
      [tasks.fiveLong, ["bug", "security"]],
    ] as const) {
      for (const label of labels) {
        await expect
          .poll(() => chipFits(page, task.identifier, label))
          .toMatchObject({ ok: true });
      }
    }
    expect(await titleFit(page, tasks.oneBugLong.identifier)).toMatchObject({
      truncated: true,
    });
    expect(await titleFit(page, tasks.fiveLong.identifier)).toEqual({
      truncated: true,
      prefixFits: true,
    });
    await expectNoHorizontalScroll(page);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/project/${outcome.id}`);
  await expect(
    page.getByRole("link", { name: tasks.oneBugLong.identifier }),
  ).toBeVisible();
  await expect
    .poll(() => chipFits(page, tasks.oneBugLong.identifier, "bug"))
    .toMatchObject({ ok: true });
  await expect
    .poll(() => chipFits(page, tasks.oneSecLong.identifier, "security"))
    .toMatchObject({ ok: true });
  await expectNoHorizontalScroll(page);
});

test("a pending project name stays blank while the task opens", async ({
  page,
}) => {
  const { api, outcome, tasks } = await seed();
  const task = tasks.oneBugLong;
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { outcomeId: null },
  });
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { outcomeId: outcome.id },
  });
  await openSignedIn(page, api);
  const isProjectRead = (url: URL) =>
    url.pathname === `/api/v1/outcomes/${outcome.id}`;
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(isProjectRead, async (route) => {
    requested.resolve();
    await release.promise;
    await route.fallback();
  });
  try {
    await page.goto(`/tasks/${task.identifier}`);
    await requested.promise;
    await expect(page.getByRole("heading", { name: task.title })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Project: loading", exact: true }),
    ).toHaveText("");
    await expect(page.getByText("added the task to a project")).toHaveCount(0);
  } finally {
    release.resolve();
  }
  const projectLink = page.getByRole("link", { name: outcome.name });
  const projectAdded = page.getByText(
    `added the task to project ${outcome.name}`,
    { exact: true },
  );
  await expect(projectLink).toBeVisible();
  await expect(projectAdded).toBeVisible();

  await page.unroute(isProjectRead);
  const refreshing = Promise.withResolvers<void>();
  const finishRefresh = Promise.withResolvers<void>();
  await page.route(isProjectRead, async (route) => {
    refreshing.resolve();
    await finishRefresh.promise;
    await route.fallback();
  });
  try {
    await page.evaluate(() =>
      window.dispatchEvent(new Event("visibilitychange")),
    );
    await refreshing.promise;
    await expect(projectLink).toBeVisible();
    await expect(projectAdded).toBeVisible();
  } finally {
    finishRefresh.resolve();
  }

  await page.unroute(isProjectRead);
  await page.route(isProjectRead, (route) => route.fulfill({ status: 503 }));
  await page.goto(`/tasks/${task.identifier}`);
  await expect(page.getByRole("heading", { name: task.title })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Project: Project", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("added the task to a project", { exact: true }),
  ).toBeVisible();
});
