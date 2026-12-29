import {
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  listOutcomesRoute,
  listStatusesRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

test("Projects shows overdue and blocked counts, searches by name, and orders by target date or name in the address", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `P${suffix}`, name: `Platform ${suffix}` },
  });
  const reader = await newReader(api, team);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const started = statuses.find((s) => s.type === "started");
  const done = statuses.find((s) => s.type === "completed");
  if (!started || !done) throw new Error("Expected started and done statuses");

  const atRisk = await api.request(createOutcomeRoute, {
    body: {
      leadTeamId: team.id,
      name: `Zeta Failover ${suffix}`,
      state: "started",
      targetOn: "2027-01-05",
    },
  });
  const healthy = await api.request(createOutcomeRoute, {
    body: {
      leadTeamId: team.id,
      name: `Alpha Launch ${suffix}`,
      state: "started",
      targetOn: "2027-02-10",
    },
  });

  const late = (
    await api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        outcomeId: atRisk.id,
        title: "Late failover task",
        statusId: started.id,
        dueOn: "2020-01-01",
      },
    })
  ).task;
  await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      outcomeId: atRisk.id,
      title: "Blocked failover task",
      statusId: started.id,
      blockedBy: [late.identifier],
    },
  });
  await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      outcomeId: healthy.id,
      title: "Healthy done task",
      statusId: done.id,
      dueOn: "2020-01-01",
    },
  });

  await openSignedIn(page, reader.api, `/projects?team=${team.key}`);

  const atRiskRow = page.locator("tbody tr", { hasText: atRisk.name });
  const healthyRow = page.locator("tbody tr", { hasText: healthy.name });
  await expect(atRiskRow).toContainText("1 overdue");
  await expect(atRiskRow).toContainText("1 blocked");
  await expect(healthyRow).not.toContainText("overdue");
  await expect(healthyRow).not.toContainText("blocked");
  await expect(healthyRow.locator("td").nth(6)).toHaveText("");

  await page.getByLabel("Order").selectOption("target");
  await expect(page).toHaveURL(/sort=target/);
  await expect(page.locator("tbody tr").first()).toContainText(atRisk.name);

  await page.getByLabel("Order").selectOption("name");
  await expect(page).toHaveURL(/sort=name/);
  await expect(page.locator("tbody tr").first()).toContainText(healthy.name);

  await page.getByLabel("Search").fill("Failover");
  await expect(page).toHaveURL(/q=Failover/);
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr").first()).toContainText(atRisk.name);

  await page.reload();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.getByLabel("Search")).toHaveValue("Failover");
  await expect(page.getByLabel("Order")).toHaveValue("name");

  if (process.env.CAPTURE_DIR) {
    await page.getByLabel("Search").fill("");
    await expect(page.locator("tbody tr")).toHaveCount(2);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({
      path: `${process.env.CAPTURE_DIR}/projects-1440.png`,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoHorizontalScroll(page);
    await page.screenshot({
      path: `${process.env.CAPTURE_DIR}/projects-390.png`,
    });
  }
});

test("Project page links overdue, blocked, and weekly finished counts to filtered tasks and keeps columns readable", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const teamA = await api.request(createProjectRoute, {
    body: { key: `A${suffix}`, name: `Core ${suffix}` },
  });
  const teamB = await api.request(createProjectRoute, {
    body: { key: `B${suffix}`, name: `Web ${suffix}` },
  });
  const reader = await newReader(api, teamA, "Sora Nakamura");
  await api.request(setProjectMemberRoute, {
    params: { key: teamB.key, actorId: reader.user.id },
    body: { role: "member" },
  });

  const { data: statusesA } = await api.request(listStatusesRoute, {
    params: { key: teamA.key },
  });
  const { data: statusesB } = await api.request(listStatusesRoute, {
    params: { key: teamB.key },
  });
  const startedA = statusesA.find((s) => s.type === "started");
  const doneA = statusesA.find((s) => s.type === "completed");
  const todoB = statusesB.find((s) => s.type === "unstarted");
  if (!startedA || !doneA || !todoB) throw new Error("Expected team statuses");

  const labelOne = await api.request(createLabelRoute, {
    body: { projectId: teamA.id, name: "Multi-Currency", color: "#2563eb" },
  });
  const labelTwo = await api.request(createLabelRoute, {
    body: { projectId: teamA.id, name: "Compliance", color: "#16a34a" },
  });

  const project = await api.request(createOutcomeRoute, {
    body: {
      leadTeamId: teamA.id,
      teamIds: [teamA.id, teamB.id],
      name: `Settlement Cutover ${suffix}`,
      state: "started",
      targetOn: "2027-01-05",
    },
  });

  const overdueTask = (
    await api.request(createTaskRoute, {
      body: {
        projectId: teamA.id,
        outcomeId: project.id,
        title: "Verify invoice rounding across currencies",
        statusId: startedA.id,
        priority: 1,
        assigneeId: reader.user.id,
        dueOn: "2020-01-01",
        labelIds: [labelOne.id, labelTwo.id],
      },
    })
  ).task;
  const blockedTask = (
    await api.request(createTaskRoute, {
      body: {
        projectId: teamB.id,
        outcomeId: project.id,
        title: "Publish billing migration notice",
        statusId: todoB.id,
        priority: 3,
        blockedBy: [overdueTask.identifier],
      },
    })
  ).task;
  const finishedTask = (
    await api.request(createTaskRoute, {
      body: {
        projectId: teamA.id,
        outcomeId: project.id,
        title: "Close reconciliation audit",
        statusId: doneA.id,
        priority: 2,
        assigneeId: reader.user.id,
      },
    })
  ).task;

  await page.setViewportSize({ width: 1440, height: 900 });
  const projectListReads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === listOutcomesRoute.path)
      projectListReads.push(request.url());
  });
  await openSignedIn(page, reader.api, `/project/${project.id}`);

  const tasksSection = page.locator("#project-tasks");
  await expect(tasksSection).toContainText(overdueTask.title);
  await expect(tasksSection).toContainText(blockedTask.title);
  await expect(tasksSection).toContainText(finishedTask.title);

  const overdueLink = page.getByRole("link", { name: "1 overdue" });
  const blockedLink = page.getByRole("link", { name: "1 blocked" });
  const finishedLink = page.getByRole("link", {
    name: "1 finished in last 7 days",
  });
  await expect(overdueLink).toBeVisible();
  await expect(blockedLink).toBeVisible();
  await expect(finishedLink).toBeVisible();

  await page.getByRole("button", { name: "Display" }).click();
  await page.getByRole("menuitemradio", { name: "No grouping" }).click();
  await page.keyboard.press("Escape");

  const overdueRow = tasksSection
    .locator("li")
    .filter({ hasText: overdueTask.title });
  const statusRatio = await overdueRow
    .getByTitle("In Progress", { exact: true })
    .evaluate((el) => el.clientWidth / Math.max(1, el.scrollWidth));
  expect(statusRatio).toBeGreaterThanOrEqual(0.75);
  await expect(overdueRow.locator("[title*=' since ']")).toHaveCount(1);

  if (process.env.CAPTURE_DIR) {
    await page.screenshot({
      path: `${process.env.CAPTURE_DIR}/project-detail-1440.png`,
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.screenshot({
      path: `${process.env.CAPTURE_DIR}/project-detail-1280.png`,
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoHorizontalScroll(page);
    await page.screenshot({
      path: `${process.env.CAPTURE_DIR}/project-detail-390.png`,
      fullPage: true,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  await overdueLink.click();
  await expect(page).toHaveURL(/due=overdue#project-tasks/);
  await expect(tasksSection).toContainText(overdueTask.title);
  await expect(tasksSection).not.toContainText(blockedTask.title);

  await page.goBack();
  await expect(tasksSection).toContainText(blockedTask.title);

  await blockedLink.click();
  await expect(page).toHaveURL(/blocked=true#project-tasks/);
  await expect(tasksSection).toContainText(blockedTask.title);
  await expect(tasksSection).not.toContainText(overdueTask.title);

  await finishedLink.click();
  await expect(page).toHaveURL(/finished=7d#project-tasks/);
  await expect(tasksSection).toContainText(finishedTask.title);
  await expect(tasksSection).not.toContainText(overdueTask.title);

  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(tasksSection).toContainText(overdueTask.title);

  await page.getByRole("button", { name: "Filter" }).click();
  await expect(
    page.getByRole("menuitem", { name: "Project", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Priority" }).hover();
  await page.getByRole("menuitemcheckbox", { name: "Urgent" }).click();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/priority=1/);
  await expect(tasksSection).toContainText(overdueTask.title);
  await expect(tasksSection).not.toContainText(blockedTask.title);

  await page.goBack();
  await expect(page).not.toHaveURL(/priority=1/);
  await expect(tasksSection).toContainText(blockedTask.title);

  await page.getByRole("button", { name: "Filter" }).click();
  await page.getByRole("menuitem", { name: "Assignee" }).hover();
  await page.getByRole("menuitemcheckbox", { name: "Me" }).click();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/assignee=me/);
  await expect(tasksSection.locator("li")).toHaveCount(2);
  await expect(tasksSection.locator("li").first()).toContainText(
    overdueTask.title,
  );

  await page.getByRole("button", { name: "Display" }).click();
  await page.getByRole("menuitem", { name: "Lowest priority first" }).click();
  await expect(tasksSection.locator("li").first()).toContainText(
    finishedTask.title,
  );

  expect(projectListReads).toEqual([]);

  if (process.env.CAPTURE_DIR) {
    await page.goto(`/teams/${teamA.key}`);
    await expect(
      page.getByRole("link", { name: overdueTask.title }),
    ).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({
      path: `${process.env.CAPTURE_DIR}/team-list-1440.png`,
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.screenshot({
      path: `${process.env.CAPTURE_DIR}/team-list-1280.png`,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoHorizontalScroll(page);
    await page.screenshot({
      path: `${process.env.CAPTURE_DIR}/team-list-390.png`,
    });
  }
});

test("Projects search does not navigate during IME composition, matches width/case/spaces, and follows Back and Clear search", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `J${suffix}`, name: `Japan ${suffix}` },
  });
  const reader = await newReader(api, team);
  const japanese = await api.request(createOutcomeRoute, {
    body: {
      leadTeamId: team.id,
      name: `請求書カットオーバー API2 ${suffix}`,
      state: "started",
    },
  });
  await api.request(createOutcomeRoute, {
    body: {
      leadTeamId: team.id,
      name: `Other Launch ${suffix}`,
      state: "started",
    },
  });

  await openSignedIn(page, reader.api, `/projects?team=${team.key}`);
  await expect(page.locator("tbody tr")).toHaveCount(2);

  const search = page.getByLabel("Search");
  await search.focus();
  await search.evaluate((el: HTMLInputElement) => {
    el.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true, data: "" }),
    );
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    setter?.call(el, "せいきゅう");
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: "せいきゅう",
        inputType: "insertCompositionText",
        isComposing: true,
      }),
    );
  });

  await expect(search).toHaveValue("せいきゅう");
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  expect(page.url()).not.toContain("q=");
  await expect(page.locator("tbody tr")).toHaveCount(2);

  await search.evaluate((el: HTMLInputElement) => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    setter?.call(el, "請求書");
    el.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data: "請求書" }),
    );
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: "請求書",
        inputType: "insertFromComposition",
        isComposing: false,
      }),
    );
  });

  await expect(page).toHaveURL(/q=/);
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr").first()).toContainText(japanese.name);

  await search.fill("  ａｐｉ２  ");
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr").first()).toContainText(japanese.name);

  await search.fill("  ｶｯﾄｵｰﾊﾞｰ  ");
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr").first()).toContainText(japanese.name);

  await search.fill("no-such-project-xyz");
  await expect(
    page.getByRole("button", { name: "Clear search" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(search).toHaveValue("");
  await expect(page.locator("tbody tr")).toHaveCount(2);

  await page.getByLabel("Order").selectOption("name");
  await expect(page).toHaveURL(/sort=name/);
  await page.goto(
    `/projects?team=${team.key}&q=${encodeURIComponent("請求書")}`,
  );
  await expect(search).toHaveValue("請求書");
  await page.goBack();
  await expect(search).toHaveValue("");
});
