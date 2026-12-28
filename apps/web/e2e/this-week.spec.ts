import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  listActivityTasksRoute,
  listStatusesRoute,
  TaskReport,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const route = "**/api/v1/activity/tasks?*";
test.use({ serviceWorkers: "block", timezoneId: "UTC" });

async function prepare() {
  const { api } = await workspace();
  const tag = uniqueSuffix();
  const team = await api.request(createProjectRoute, {
    body: { key: `PR${tag.toUpperCase()}`, name: "Print studio" },
  });
  const reader = await newReader(api, team, "Casey");
  return { api, team, reader, tag };
}

test("copy uses the displayed snapshot, refresh updates it, and By day survives unavailable reports", async ({
  page,
  context,
}) => {
  const { reader, team } = await prepare();
  await reader.api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Prepare swatches" },
  });
  const since = new Date(Date.now() - 86400000).toISOString();
  const sample = TaskReport.parse(
    await reader.api.request(listActivityTasksRoute, {
      query: { mode: "report", since },
    }),
  ).rows[0];
  if (!sample) throw new Error("Expected a report row");

  const subjects = [
    "proof",
    "color pass",
    "stock sample",
    "binding",
    "cover",
    "layout",
    "press run",
    "spine",
    "insert",
    "packing slip",
  ];
  const actions = ["Check the", "Prepare the", "Approve the", "Deliver the"];
  const asOf = "2026-12-25T17:00:00.000Z";
  const people = [
    { id: reader.user.id, kind: "human", name: "Casey" },
    {
      id: "0190f6a0-0000-7000-8000-000000000011",
      kind: "agent",
      name: "Morgan",
    },
    {
      id: "0190f6a0-0000-7000-8000-000000000012",
      kind: "human",
      name: "Ellis",
    },
  ];
  const rows = Array.from({ length: 40 }, (_, i) => {
    const outcome = i < 20 ? "completed" : i < 25 ? "canceled" : "open";
    const hours = (i < 20 ? i * 5 : i < 25 ? (i - 20) * 23 : (i - 25) * 7) + 2;
    const at = new Date(Date.parse(asOf) - hours * 3_600_000).toISOString();
    return {
      ...sample,
      updatedAt: at,
      task: {
        ...sample.task,
        id: crypto.randomUUID(),
        identifier: `PRINT-${i + 1}`,
        title: `${actions[Math.floor(i / 10)]} ${subjects[i % 10]}${i === 3 ? " with the revised margins and the final paper stock" : ""}`,
      },
      status: {
        ...sample.status,
        name:
          outcome === "completed"
            ? "Done"
            : outcome === "canceled"
              ? "Canceled"
              : "In progress",
        type: outcome === "open" ? "started" : outcome,
      },
      holder:
        i === 25
          ? { ...people[0], name: "Waiting Person" }
          : i === 26
            ? null
            : people[i % 3],
      isWaiting: i === 25 || i === 26,
      isBlocked: i === 27,
      finishedAt: outcome === "open" ? null : at,
      closer: outcome !== "open" && i % 7 !== 6 ? people[i % 3] : null,
      outcome,
      openMs: i * 7 * 60000,
      totalOpenMs: i * 7 * 60000,
      agentMs: i * 3 * 60000,
      waitMs: i % 4 === 0 ? null : i * 60000,
    };
  });
  let denied = false;
  let oldServer = false;
  let overflow = false;
  let reportReads = 0;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          window.dispatchEvent(
            new CustomEvent("report-copy", { detail: text }),
          );
          if (document.body.hasAttribute("data-deny-clipboard")) {
            throw new Error("Clipboard denied");
          }
        },
      },
    });
    document.addEventListener("DOMContentLoaded", () => {
      window.addEventListener("report-copy", (event) =>
        document.body.setAttribute(
          "data-copy",
          (event as CustomEvent<string>).detail,
        ),
      );
    });
  });
  await page.route(route, (r) => {
    reportReads++;
    if (overflow)
      return r.fulfill({
        status: 400,
        contentType: "application/problem+json",
        json: {
          type: "urn:resolay:problem:validation",
          title: "Validation failed",
          status: 400,
          errors: [
            {
              in: "query",
              pointer: "/since",
              detail: "Too large.",
            },
          ],
        },
      });
    if (oldServer) return r.fulfill({ status: 404 });
    if (denied) return r.fulfill({ status: 403 });
    return r.fulfill({
      json: {
        asOf,
        lastSeq: 1,
        pruned: false,
        quietOpen: 17,
        rows,
      },
    });
  });
  await page.clock.setFixedTime(new Date(asOf));
  await openSignedIn(page, reader.api, "/activity?group=task&period=week");
  const copy = page.getByRole("button", { name: "Copy 40 tasks as Markdown" });
  await expect(copy).toBeVisible();
  await expect(page.getByRole("heading", { name: "Still open 32" })).toHaveText(
    "Still open 32",
  );
  await expect(
    page.getByRole("button", { name: "Include 17 quiet tasks" }),
  ).toBeVisible();
  await expect(page.locator("[data-row]")).toHaveCount(40);
  const first = page.locator("[data-row]").first();
  await expect(first).toHaveAccessibleDescription("Done 2 hours ago By Casey");
  await expect(page.locator("[data-row]").nth(1)).toHaveAccessibleDescription(
    /Done 7 hours ago By Morgan · Open total 7 min · Agents in period 3 min · Waited in period 1 min/,
  );
  await expect(page.locator("[data-row]").nth(6)).not.toContainText(
    "By unknown",
  );
  const waiting = page.getByRole("link", { name: /^PRINT-26 / });
  const hiddenHolder = page.getByRole("link", { name: /^PRINT-27 / });
  await expect(waiting).toHaveAccessibleDescription(
    /Waiting for Waiting Person/,
  );
  await expect(hiddenHolder).toHaveAccessibleDescription(
    /Waiting for a person/,
  );
  await expect(hiddenHolder).not.toHaveAccessibleDescription(/Waiting Person/);
  const captures = process.env.RESOLAY_REPORT_CAPTURES;
  if (captures) await mkdir(captures, { recursive: true });
  for (const width of [1280, 390]) {
    await resizeApp(page, { width, height: 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    if (!captures) continue;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({
        path: join(captures, `report-${width}-${colorScheme}.png`),
        fullPage: true,
      });
    }
  }
  await first.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator("[data-row]").nth(1)).toBeFocused();
  const edited = rows[0];
  if (!edited) throw new Error("Expected a task to edit");
  edited.task.title = "Check the signed proof";
  const refresh = page.getByRole("button", { name: "Refresh" });
  const reads = reportReads;
  await copy.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("status").filter({ hasText: "Copied." }),
  ).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute(
    "data-copy",
    /Check the proof/,
  );
  await expect(first).toContainText("Check the proof");
  expect(reportReads).toBe(reads);

  await refresh.click();
  await expect(first).toContainText("Check the signed proof");
  await page.evaluate(() =>
    document.body.setAttribute("data-deny-clipboard", ""),
  );
  await copy.click();
  const manual = page.getByRole("textbox", { name: "Report Markdown" });
  await expect(manual).toHaveValue(/Check the signed proof/);
  const copied = await manual.inputValue();
  expect(copied.match(/^- \[/gm)).toHaveLength(40);
  expect(copied).not.toContain("Waiting Person");
  for (const identifier of ["PRINT-26", "PRINT-27"]) {
    expect(
      copied.split("\n").find((line) => line.startsWith(`- [${identifier}]`)),
    ).toContain("Waiting for a person");
  }
  expect(copied).toContain(
    "Open total 7 min · With agents in period 3 min · Waited for a person in period 1 min",
  );
  await manual.focus();
  expect(
    await manual.evaluate(
      (el: HTMLTextAreaElement) => el.selectionEnd - el.selectionStart,
    ),
  ).toBe(copied.length);
  denied = true;
  await refresh.click();
  await expect(page.getByRole("alert")).toContainText("Could not load report");
  await expect(manual).toHaveCount(0);
  overflow = true;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("alert")).toContainText("exceeds 5,000 rows");
  await expect(page.locator("[data-row]")).toHaveCount(0);
  overflow = false;
  oldServer = true;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("alert")).toContainText("Try By day");
  await setWorkerOffline(context, true);
  await expect(page.getByText("Connect to review")).toBeVisible();
  await expect(copy).toHaveCount(0);
  await setWorkerOffline(context, false);
  await page.getByRole("button", { name: "By day", exact: true }).click();
  await expect(
    page.getByRole("list", { name: "Activity entries" }),
  ).toBeVisible();
});

test("quiet tasks replace the report, stay through refresh, and can return to the summary", async ({
  page,
}) => {
  const { reader, team } = await prepare();
  const view = await reader.api.request(createViewRoute, {
    body: { teamId: team.id, name: "Print queue", viewType: "allTasks" },
  });
  await reader.api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Proof the cover" },
  });
  const initial = TaskReport.parse(
    await reader.api.request(listActivityTasksRoute, {
      query: {
        mode: "report",
        since: new Date(Date.now() - 86400000).toISOString(),
        joined: "false",
        view: view.id,
      },
    }),
  );
  const [listed] = initial.rows;
  if (!listed) throw new Error("Expected a report row");
  const quiet = {
    ...listed,
    task: {
      ...listed.task,
      id: crypto.randomUUID(),
      identifier: "PRINT-2",
      title: "Order paper",
    },
  };
  const summary = {
    ...initial,
    asOf: "2026-12-25T17:00:00.000Z",
    quietOpen: 1,
  };
  const expanded = {
    ...summary,
    asOf: "2026-12-28T18:00:00.000Z",
    quietOpen: 0,
    rows: [
      { ...listed, task: { ...listed.task, title: "Approve the cover" } },
      quiet,
    ],
  };
  let failure: "old" | "overflow" | "access" | undefined;
  const requests: URLSearchParams[] = [];
  await page.route(route, (r) => {
    const params = new URL(r.request().url()).searchParams;
    requests.push(params);
    if (!params.has("includeQuiet")) return r.fulfill({ json: summary });
    if (failure === "access") return r.fulfill({ status: 403 });
    if (failure)
      return r.fulfill({
        status: 400,
        contentType: "application/problem+json",
        json: {
          type: "urn:resolay:problem:validation",
          title: "Request validation failed",
          status: 400,
          errors: [
            {
              in: "query",
              pointer: failure === "old" ? "" : "/since",
              detail:
                failure === "old" ? "Unrecognized query key." : "Too large.",
            },
          ],
        },
      });
    return r.fulfill({ json: expanded });
  });
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "clipboard", { value: undefined }),
  );
  await page.clock.setFixedTime(new Date(summary.asOf));
  const path = `/activity?group=task&period=week&view=${view.id}&outcome=open`;
  await openSignedIn(page, reader.api, path);
  const include = page.getByRole("button", { name: "Include 1 quiet task" });
  const rows = page.locator("main [data-row]");
  await expect(include).toBeVisible();
  await expect(rows).toHaveCount(1);
  const heading = page.getByRole("heading", { name: "Still open 2" });
  await expect(heading).toHaveText("Still open");
  const reportStatus = page
    .getByRole("status")
    .filter({ hasText: "Approximate times" });
  const originalStatus = await reportStatus.textContent();
  const captures = process.env.RESOLAY_REPORT_CAPTURES;
  if (captures) await mkdir(captures, { recursive: true });
  const checkWidths = async (name: string) => {
    for (const width of [1280, 390]) {
      await resizeApp(page, { width, height: 900 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      if (captures)
        await page.screenshot({
          path: join(captures, `quiet-${name}-${width}.png`),
        });
    }
  };
  await checkWidths("summary");
  await page.clock.setFixedTime(new Date(expanded.asOf));
  await include.click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Approve the cover");
  await expect(reportStatus).not.toHaveText(originalStatus ?? "");
  await expect(heading).toHaveText("Still open");
  expect(requests[0]?.get("view")).toBe(view.id);
  expect(requests[0]?.get("joined")).toBe("false");
  const expected = new URLSearchParams(requests[0]);
  expected.set("includeQuiet", "true");
  expect(Object.fromEntries(requests[1] ?? [])).toEqual(
    Object.fromEntries(expected),
  );
  await checkWidths("expanded");
  const copy = page.getByRole("button", { name: "Copy 2 tasks as Markdown" });
  await copy.click();
  const manual = page.getByRole("textbox", { name: "Report Markdown" });
  await expect(manual).toHaveValue(/Order paper/);
  const text = await manual.inputValue();
  expect(text).toContain("### Still open 2");
  expect([...text.matchAll(/^- \[(.*?)\]/gm)].map((entry) => entry[1])).toEqual(
    [listed.task.identifier, quiet.task.identifier],
  );

  const refresh = page.getByRole("button", { name: "Refresh" });
  const back = page.getByRole("button", { name: "Back to summary" });
  const alert = page.getByRole("alert");
  failure = "old";
  await refresh.click();
  await expect(alert).toContainText("Unavailable");
  expect(Object.fromEntries(requests.at(-1) ?? [])).toEqual(
    Object.fromEntries(expected),
  );
  await expect(manual).toHaveCount(0);
  await expect(rows).toHaveCount(0);
  await back.click();
  await expect(include).toBeVisible();
  expect(requests.at(-1)?.get("since")).toBe(expected.get("since"));

  failure = "overflow";
  await include.click();
  await expect(alert).toContainText("exceeds 5,000 rows");
  await expect(alert).toContainText("saved Team view");
  await back.click();
  await expect(include).toBeVisible();

  failure = undefined;
  await include.click();
  await expect(copy).toBeVisible();
  failure = "access";
  await refresh.click();
  await expect(alert).toContainText("Could not load report");
  await expect(rows).toHaveCount(0);
  await expect(copy).toHaveCount(0);
  await page.getByRole("button", { name: "By day", exact: true }).click();
  await page.goto(path);
  await expect(include).toBeVisible();
});

test("Agents links and saved filter links open the named report scope", async ({
  page,
}) => {
  const { api, reader, team, tag } = await prepare();
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Willow", handle: `willow-${tag}` },
  });
  const view = await reader.api.request(createViewRoute, {
    body: { teamId: team.id, name: "Press queue", viewType: "activeTasks" },
  });
  await openSignedIn(page, reader.api, "/agents?closed=true");
  await expect(
    page.getByRole("button", { name: "Period: Last 24 hours" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Outcome: Closed" }),
  ).toBeVisible();
  await page.goto(`/agents?agent=${agent.id}`);
  await page.getByRole("link", { name: "Status changes across teams" }).click();
  await expect(page).toHaveURL(new RegExp(`/activity\\?.*actor=${agent.id}`));
  await expect(
    page.getByRole("button", { name: "Actor: Willow" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Kind: Status" }),
  ).toBeVisible();
  await page.goBack();
  await page.getByRole("link", { name: "This week" }).click();
  await expect(
    page.getByRole("button", { name: "Outcome: Completed" }),
  ).toBeVisible();
  const by = page.getByRole("button", { name: "By: Willow" });
  await by.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Willow" }),
  ).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await expect(by).toBeFocused();
  const completed = page.getByRole("heading", { name: "Completed 0" });
  await expect(completed).toHaveText("Completed");
  await expect(
    page.getByRole("status").filter({
      hasText: "Approximate times",
    }),
  ).toContainText("Completed 0");

  const path = `/teams/${team.key}/views/${view.id}`;
  await page.goto(path);
  await page.getByRole("link", { name: "This week" }).click();
  await expect(
    page.getByText("Press queue (version 1)", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "All visible teams" }),
  ).toBeVisible();
  await page.goto(
    `${path}?draft=${encodeURIComponent(JSON.stringify({ version: view.version, filter: [{ field: "text", operator: "is", values: ["Press"] }] }))}`,
  );
  await expect(page.getByText("Changed, not saved")).toBeVisible();
  await expect(page.getByRole("link", { name: "This week" })).toHaveCount(0);
});

test("the report counts and copies every row before Show more moves focus", async ({
  page,
}) => {
  const { reader, team } = await prepare();
  await reader.api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Print labels" },
  });
  const since = new Date(Date.now() - 86400000).toISOString();
  const report = TaskReport.parse(
    await reader.api.request(listActivityTasksRoute, {
      query: { mode: "report", since },
    }),
  );
  const sample = report.rows[0];
  if (!sample) throw new Error("Expected an open task");
  const rows = Array.from({ length: 51 }, (_, i) => ({
    ...sample,
    task: {
      ...sample.task,
      id: crypto.randomUUID(),
      identifier: `PRINT-${i + 1}`,
    },
  }));
  await page.route(route, (r) => r.fulfill({ json: { ...report, rows } }));
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "clipboard", { value: undefined }),
  );
  await openSignedIn(page, reader.api, "/activity?group=task&period=week");
  const links = page.locator("main [data-row]");
  await expect(links).toHaveCount(50);
  await expect(
    page.getByRole("heading", { name: "Still open 51" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Copy 51 tasks as Markdown" }).click();
  const manual = page.getByRole("textbox", { name: "Report Markdown" });
  await expect(manual).toHaveValue(/PRINT-51/);
  expect((await manual.inputValue()).match(/^- \[/gm)).toHaveLength(51);
  const more = page.getByRole("button", { name: "Show more" });
  await more.click();
  await expect(links).toHaveCount(51);
  await expect(links.last()).toBeFocused();
  await expect(more).toHaveCount(0);
});

test("a period change keeps the report and its selected outcome", async ({
  page,
}) => {
  const { reader, team } = await prepare();
  const { data: statuses } = await reader.api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  await reader.api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Ship the books",
      statusId: statuses.find(({ type }) => type === "completed")?.id,
    },
  });
  const week = "/activity?group=task&period=week";
  const choosePeriod = async (name: string) => {
    await page.getByRole("button", { name: /^Period:/ }).click();
    await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
  };
  const copy = page.getByRole("button", { name: "Copy 1 task as Markdown" });
  const outcome = (name: string) =>
    page.getByRole("button", { name: `Outcome: ${name}` });
  await openSignedIn(page, reader.api, week);
  await expect(outcome("All outcomes")).toBeVisible();
  await choosePeriod("Last 7 days");
  await expect(outcome("All outcomes")).toBeVisible();
  await expect(copy).toBeVisible();
  await page.reload();
  await expect(copy).toBeVisible();
  await choosePeriod("This week");
  await outcome("All outcomes").click();
  await page
    .getByRole("menuitemcheckbox", { name: "Completed", exact: true })
    .click();
  await choosePeriod("Last 7 days");
  await expect(outcome("Completed")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Completed 1" }),
  ).toBeVisible();
  await expect(copy).toBeVisible();
  await choosePeriod("Since last review");
  await expect(page.getByRole("status", { name: "Changes" })).toBeVisible();
  await expect(outcome("Completed")).toHaveCount(0);
  await expect(copy).toBeHidden();
  await choosePeriod("This week");
  await outcome("All outcomes").click();
  await page
    .getByRole("menuitemcheckbox", { name: "Completed", exact: true })
    .click();
  await page.route(route, (r) => r.fulfill({ status: 503 }));
  await choosePeriod("Last 24 hours");
  await expect(page.getByRole("alert")).toContainText("Could not load report.");
  await expect(outcome("Completed")).toBeVisible();
  await page.unroute(route);
  await page.goto("/activity?group=task&period=7d");
  await expect(page.getByRole("status", { name: "Changes" })).toContainText(
    "1 changed",
  );
});

test("report ordering, By counts, Since last review, and 390 px width work together", async ({
  page,
}) => {
  const { reader, team } = await prepare();
  await reader.api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Order check" },
  });
  const since = new Date(Date.now() - 86400000).toISOString();
  const sample = TaskReport.parse(
    await reader.api.request(listActivityTasksRoute, {
      query: { mode: "report", since },
    }),
  ).rows[0];
  if (!sample) throw new Error("Expected a report row");

  const asOf = "2026-12-28T17:00:00.000Z";
  const casey = { id: reader.user.id, kind: "human" as const, name: "Casey" };
  const willow = {
    id: "0190f6a0-0000-7000-8000-000000000021",
    kind: "agent" as const,
    name: "Willow",
  };
  const makeRow = (
    n: number,
    title: string,
    closer: typeof casey | typeof willow,
    times: {
      openMs: number;
      totalOpenMs: number;
      agentMs: number;
      waitMs: number;
    },
  ) => ({
    ...sample,
    updatedAt: asOf,
    finishedAt: asOf,
    outcome: "completed" as const,
    closer,
    status: { ...sample.status, name: "Done", type: "completed" as const },
    task: {
      ...sample.task,
      id: crypto.randomUUID(),
      identifier: `ORD-${n}`,
      title,
    },
    ...times,
  });
  const rows = [
    makeRow(1, "Recent db-replica-2 fix", casey, {
      openMs: 60 * 60_000,
      totalOpenMs: 2 * 86_400_000,
      agentMs: 30 * 60_000,
      waitMs: 15 * 60_000,
    }),
    makeRow(2, "Stuck signing-key rotation", willow, {
      openMs: 22 * 3_600_000,
      totalOpenMs: 20 * 86_400_000,
      agentMs: 4 * 3_600_000,
      waitMs: 5 * 60_000,
    }),
    makeRow(3, "Long human review", casey, {
      openMs: 5 * 3_600_000,
      totalOpenMs: 5 * 86_400_000,
      agentMs: 10 * 60_000,
      waitMs: 3 * 3_600_000,
    }),
  ];
  let holdReport: PromiseWithResolvers<void> | undefined;
  await page.route(route, async (r) => {
    const mode = new URL(r.request().url()).searchParams.get("mode");
    if (mode !== "report") return r.continue();
    if (holdReport) await holdReport.promise;
    return r.fulfill({
      json: { asOf, lastSeq: 1, pruned: false, quietOpen: 0, rows },
    });
  });
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "clipboard", { value: undefined }),
  );
  await page.clock.setFixedTime(new Date(asOf));
  await openSignedIn(
    page,
    reader.api,
    "/activity?group=task&period=week&outcome=completed",
  );
  const rowKeys = () =>
    page
      .locator("main [data-row]")
      .evaluateAll((els) =>
        els.map((el) => el.getAttribute("aria-label")?.split(" ")[0] ?? ""),
      );
  await expect(page.locator("main [data-row]")).toHaveCount(3);
  await expect.poll(rowKeys).toEqual(["ORD-1", "ORD-2", "ORD-3"]);
  await expect(
    page.getByRole("link", { name: /^ORD-2 / }),
  ).toHaveAccessibleDescription(
    /Open total 20 days · Agents in period 4 h 0 min · Waited in period 5 min/,
  );

  await page.getByRole("button", { name: "By: Anyone" }).click();
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Casey (2)", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Willow (1)", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  const chooseOrder = async (name: string) => {
    await page.getByRole("button", { name: /^Order:/ }).click();
    await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
  };
  await chooseOrder("Longest open");
  await expect(page).toHaveURL(/sort=open/);
  await expect.poll(rowKeys).toEqual(["ORD-2", "ORD-3", "ORD-1"]);

  await chooseOrder("Longest wait");
  await expect(page).toHaveURL(/sort=wait/);
  await expect.poll(rowKeys).toEqual(["ORD-3", "ORD-1", "ORD-2"]);

  holdReport = Promise.withResolvers<void>();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Order: Longest wait" }),
  ).toBeVisible();
  await expect
    .poll(async () => {
      const keys = await rowKeys();
      if (holdReport) {
        holdReport.resolve();
        holdReport = undefined;
      }
      return keys;
    })
    .toEqual(["ORD-3", "ORD-1", "ORD-2"]);

  await page.getByRole("button", { name: "Copy 3 tasks as Markdown" }).click();
  const manual = page.getByRole("textbox", { name: "Report Markdown" });
  await expect(manual).toBeVisible();
  await expect
    .poll(async () =>
      [...(await manual.inputValue()).matchAll(/^- \[(.*?)\]/gm)].map(
        (m) => m[1],
      ),
    )
    .toEqual(["ORD-3", "ORD-1", "ORD-2"]);
  const copied = await manual.inputValue();
  expect(copied).toContain("db-replica-2");
  expect(copied).toContain("signing-key");
  expect(copied).toContain("Open total 20 days");

  await resizeApp(page, { width: 390, height: 900 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBe(390);

  await page.getByRole("button", { name: /^Period:/ }).click();
  await page
    .getByRole("menuitemcheckbox", { name: "Since last review", exact: true })
    .click();
  await expect(page.getByRole("status", { name: "Changes" })).toBeVisible();
  await expect(page).not.toHaveURL(/report=|outcome=|sort=/);
  await expect(page.getByRole("button", { name: /^Order:/ })).toHaveCount(0);

  await page.goto(
    "/activity?group=task&report=true&outcome=completed&sort=open",
  );
  await expect(page.getByRole("status", { name: "Changes" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Order:/ })).toHaveCount(0);
});
