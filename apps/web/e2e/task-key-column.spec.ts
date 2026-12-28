import {
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { expectEllipsis, resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function resize(page: Page, width: number, selector: string) {
  const container = page.locator(selector).first();
  const previousWidth = await container.evaluate(
    (element) => element.getBoundingClientRect().width,
  );
  const previousViewport = page.viewportSize()?.width;
  await resizeApp(page, { width, height: 844 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.clientWidth))
    .toBe(width);
  if (previousViewport !== width) {
    await expect
      .poll(() =>
        container.evaluate((element) => element.getBoundingClientRect().width),
      )
      .not.toBe(previousWidth);
  }
}

async function checkRows(
  page: Page,
  identifiers: string[],
  compact: boolean,
  wrappedTitle?: string,
) {
  const rows = page
    .getByRole("main")
    .getByRole("listitem")
    .filter({ has: page.locator("[data-row]") });
  await expect(rows).toHaveCount(identifiers.length);
  await expect(async () => {
    const measurements = await rows.evaluateAll((elements) =>
      elements.map((row) => {
        const link = row.querySelector<HTMLAnchorElement>("[data-row]");
        const ids = link?.getAttribute("aria-labelledby")?.split(" ") ?? [];
        const identifier = document.getElementById(ids[0] ?? "");
        const title = document.getElementById(ids[1] ?? "");
        const status = row.querySelector<HTMLElement>(
          'button[aria-label^="Status:"]',
        );
        const holder = row.querySelector<HTMLElement>('[id$="holder"]');
        if (!identifier || !title || !status || !holder || !link) return null;
        const range = document.createRange();
        range.selectNodeContents(identifier);
        const rect = identifier.getBoundingClientRect();
        const statusRect = status.getBoundingClientRect();
        return {
          text: identifier.textContent,
          lines: range.getClientRects().length,
          fits: identifier.scrollWidth <= identifier.clientWidth,
          gap: statusRect.left - rect.right,
          textGap: statusRect.left - range.getBoundingClientRect().right,
          statusX: statusRect.left,
          titleX: title.getBoundingClientRect().left,
          titleTop: title.getBoundingClientRect().top,
          titleWidth: title.getBoundingClientRect().width,
          titleHeight: title.getBoundingClientRect().height,
          titleLineHeight: parseFloat(getComputedStyle(title).lineHeight),
          identifierBottom: rect.bottom,
          rowWidth: row.clientWidth,
          rowScroll: row.scrollWidth,
          rowHeight: row.getBoundingClientRect().height,
          linkWidth: link.getBoundingClientRect().width,
          innerWidth:
            row.clientWidth -
            parseFloat(getComputedStyle(row).paddingLeft) -
            parseFloat(getComputedStyle(row).paddingRight),
          heightWithoutTitle:
            Math.max(
              identifier.getBoundingClientRect().height,
              status.getBoundingClientRect().height,
              row
                .querySelector<HTMLElement>('button[aria-label^="Priority:"]')
                ?.getBoundingClientRect().height ?? 0,
            ) +
            Math.max(holder.getBoundingClientRect().height, 24) +
            parseFloat(getComputedStyle(row).paddingTop) +
            parseFloat(getComputedStyle(row).paddingBottom) +
            parseFloat(getComputedStyle(row).borderTopWidth) +
            parseFloat(getComputedStyle(row).borderBottomWidth),
        };
      }),
    );
    expect(measurements).not.toContain(null);
    const items = measurements.filter((item) => item !== null);
    const first = items[0];
    if (!first) throw new Error("No task rows");
    expect(items.map((item) => item.text).sort()).toEqual(
      [...identifiers].sort(),
    );
    for (const item of items) {
      expect(item.lines).toBe(1);
      expect(item.fits, JSON.stringify(item)).toBe(true);
      expect(item.gap).toBeGreaterThanOrEqual(0);
      expect(Math.abs(item.statusX - first.statusX)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(item.titleX - first.titleX)).toBeLessThanOrEqual(0.5);
      expect(item.rowScroll).toBeLessThanOrEqual(item.rowWidth);
      if ((page.viewportSize()?.width ?? 0) < 768) {
        const titleHeight =
          item.titleLineHeight * (item.text === wrappedTitle ? 2 : 1);
        expect(Math.abs(item.titleHeight - titleHeight)).toBeLessThanOrEqual(
          0.5,
        );
        expect(item.titleTop).toBeGreaterThanOrEqual(item.identifierBottom);
        expect(
          Math.abs(item.rowHeight - item.heightWithoutTitle - titleHeight),
        ).toBeLessThanOrEqual(0.5);
        expect(Math.abs(item.linkWidth - item.innerWidth)).toBeLessThanOrEqual(
          2,
        );
      } else {
        expect(item.rowHeight).toBe(40);
        expect(item.titleWidth).toBeGreaterThanOrEqual(96);
      }
      if (compact) expect(item.textGap).toBeLessThanOrEqual(10);
    }
  }).toPass({ timeout: 5000 });
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    )
    .toBe(true);
  await expect
    .poll(
      () =>
        rows.evaluateAll((elements) =>
          elements.every((row) => {
            const list = row.closest("ul");
            return list !== null && list.scrollWidth <= list.clientWidth;
          }),
        ),
      { timeout: 15_000 },
    )
    .toBe(true);
}

test("task identifiers fit across list groups and board widths while narrow rows keep three lines and full-width titles", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { api } = await workspace();
  const shortKey = `Q${test.info().repeatEachIndex}`;
  const short = await api.request(createProjectRoute, {
    body: { key: shortKey, name: `Short ${shortKey}` },
  });
  const key = `Q${uniqueSuffix(9).toUpperCase()}`;
  const long = await api.request(createProjectRoute, {
    body: { key, name: `Long ${key}` },
  });
  const reader = await newReader(api, short);
  const delegate = await newReader(
    api,
    short,
    `Bartholomew Featherstonehaugh the Younger ${key}`,
  );
  for (const { user } of [reader, delegate]) {
    await api.request(setProjectMemberRoute, {
      params: { key: long.key, actorId: user.id },
      body: { role: "member" },
    });
  }
  const status = await api.request(createStatusRoute, {
    params: { key: long.key },
    body: {
      name: "A very long synthetic status label for this task",
      type: "started",
      color: "#5e6ad2",
    },
  });
  const clippedStatusName = "A".repeat(50);
  const clippedStatus = await api.request(createStatusRoute, {
    params: { key: long.key },
    body: { name: clippedStatusName, type: "started", color: "#5e6ad2" },
  });
  const { task: shortTask } = await api.request(createTaskRoute, {
    body: {
      projectId: short.id,
      title: "Short task with a descriptive title",
      assigneeId: reader.user.id,
      delegateId: delegate.user.id,
    },
  });
  const { task: blocker } = await api.request(createTaskRoute, {
    body: { projectId: long.id, title: "Synthetic blocker" },
  });
  const { task: longTask } = await api.request(createTaskRoute, {
    body: {
      projectId: long.id,
      title: "Prepare the monthly workshop equipment order",
      assigneeId: reader.user.id,
      delegateId: delegate.user.id,
      statusId: status.id,
      blockedBy: [blocker.id],
    },
  });
  await api.request(createTaskRoute, {
    body: { projectId: long.id, title: "Clip", statusId: clippedStatus.id },
  });
  const longIdentifier = "ABCDEFGHIJ-123456789";
  const shortIdentifier = "AB-1";
  await page.route("**/api/v1/tasks?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data = body.data.map((task: { id: string; identifier: string }) => ({
      ...task,
      identifier:
        task.id === longTask.id
          ? longIdentifier
          : task.id === shortTask.id
            ? shortIdentifier
            : task.identifier,
    }));
    await route.fulfill({ response, json: body });
  });
  await openSignedIn(page, reader.api);
  await expect(page.getByRole("link", { name: longIdentifier })).toBeVisible();
  await expect(
    page.getByText(`Delegated to ${delegate.user.displayName}`),
  ).toHaveCount(2);
  for (const width of [1280, 768, 390, 320]) {
    await resize(page, width, "main li:has([data-row])");
    await checkRows(
      page,
      [shortIdentifier, longIdentifier],
      false,
      width === 320 ? longIdentifier : undefined,
    );
  }
  await page.goto(`/projects/${short.key}`);
  await expect(page.getByRole("link", { name: shortIdentifier })).toBeVisible();
  for (const width of [1280, 390, 320]) {
    await resize(page, width, "main li:has([data-row])");
    await checkRows(page, [shortIdentifier], true);
  }
  await page.goto(`/projects/${long.key}`);
  await expect(page.getByRole("link", { name: longIdentifier })).toBeVisible();
  await resize(page, 768, "main li:has([data-row])");
  await page.getByRole("button", { name: "Display" }).click();
  const priorityWrite = page.waitForResponse(
    (response) =>
      ["POST", "PATCH"].includes(response.request().method()) &&
      response.url().includes("/api/v1/view-preferences"),
  );
  await page
    .getByRole("group", { name: "Grouping" })
    .getByRole("menuitemradio", { name: "Priority" })
    .click();
  expect((await priorityWrite).ok()).toBe(true);
  const projectRow = page
    .getByRole("region", { name: "No priority", exact: true })
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: longIdentifier }) });
  await expect(
    projectRow.getByText("A very long synthetic status label for this task", {
      exact: true,
    }),
  ).toHaveCount(1);
  await expect(projectRow.getByText("Blocked", { exact: true })).toBeVisible();
  await expect(
    projectRow.getByText(`Delegated to ${delegate.user.displayName}`),
  ).toBeVisible();
  await expect(async () => {
    const result = await projectRow.evaluate((row) => {
      const link = row.querySelector<HTMLAnchorElement>("[data-row]");
      const ids = link?.getAttribute("aria-labelledby")?.split(" ") ?? [];
      const identifier = document.getElementById(ids[0] ?? "");
      const holder = row.querySelector<HTMLElement>('[id$="holder"]');
      const status = row.querySelector<HTMLElement>('[id$="summary"] span');
      if (!identifier || !link || !holder || !status)
        throw new Error("Missing project row fields");
      const delegate = holder.lastElementChild;
      if (!(delegate instanceof HTMLElement))
        throw new Error("Missing delegate name");
      const lineCount = (element: HTMLElement) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return new Set(Array.from(range.getClientRects(), (rect) => rect.top))
          .size;
      };
      const range = document.createRange();
      range.selectNodeContents(identifier);
      const bounds = row.getBoundingClientRect();
      return {
        lines: range.getClientRects().length,
        statusLines: lineCount(status),
        delegateLines: lineCount(delegate),
        fits: identifier.scrollWidth <= identifier.clientWidth,
        titleWidth: link.getBoundingClientRect().width,
        contained: [identifier, holder, status].every((element) => {
          const rect = element.getBoundingClientRect();
          return rect.left >= bounds.left && rect.right <= bounds.right;
        }),
        rowFits: row.scrollWidth <= row.clientWidth,
        pageFits:
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      };
    });
    expect(result.lines).toBe(1);
    expect([result.statusLines, result.delegateLines]).toEqual([1, 1]);
    expect(result.fits).toBe(true);
    expect(result.titleWidth).toBeGreaterThanOrEqual(96);
    expect(result.contained).toBe(true);
    expect(result.rowFits).toBe(true);
    expect(result.pageFits).toBe(true);
  }).toPass();
  await page.goto(`/projects/${long.key}?view=board`);
  const board = page.getByRole("region", { name: "Board" });
  const card = board
    .getByRole("region", { name: "No priority", exact: true })
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: longIdentifier }) });
  await expect(card).toBeVisible({ timeout: 15_000 });
  for (const width of [1280, 768, 390, 320]) {
    await resize(page, width, '[aria-label="Board"]');
    await expect(async () => {
      const result = await card.evaluate((element) => {
        const link = element.querySelector<HTMLAnchorElement>("[data-row]");
        const ids = link?.getAttribute("aria-labelledby")?.split(" ") ?? [];
        const identifier = document.getElementById(ids[0] ?? "");
        const holder = element.querySelector<HTMLElement>(`[id$="holder"]`);
        const lane = element.closest<HTMLElement>("[data-row-column]");
        if (!identifier || !holder || !lane)
          throw new Error("Missing card fields");
        const range = document.createRange();
        range.selectNodeContents(identifier);
        return {
          lines: range.getClientRects().length,
          fits: identifier.scrollWidth <= identifier.clientWidth,
          gap:
            holder.getBoundingClientRect().left -
            identifier.getBoundingClientRect().right,
          cardLeft: element.getBoundingClientRect().left,
          laneLeft: lane.getBoundingClientRect().left,
          laneScroll: lane.scrollWidth,
          laneWidth: lane.clientWidth,
          cardRight: element.getBoundingClientRect().right,
          laneRight: lane.getBoundingClientRect().right,
          cardScroll: element.scrollWidth,
          cardWidth: element.clientWidth,
        };
      });
      expect(result.lines).toBe(1);
      expect(result.fits).toBe(true);
      expect(result.gap).toBeGreaterThanOrEqual(0);
      expect(result.cardLeft).toBeGreaterThanOrEqual(result.laneLeft);
      expect(result.cardRight).toBeLessThanOrEqual(result.laneRight);
      expect(result.laneScroll).toBeLessThanOrEqual(result.laneWidth);
      expect(result.cardScroll).toBeLessThanOrEqual(result.cardWidth);
      await expect(
        card.getByText(delegate.user.displayName, { exact: true }),
      ).toBeVisible();
    }).toPass();
  }
  await page.goto(`/projects/${long.key}`);
  await resize(page, 320, "main li:has([data-row])");
  await page.getByRole("button", { name: "Display" }).click();
  await page
    .getByRole("group", { name: "Grouping" })
    .getByRole("menuitemradio", { name: "Status" })
    .click();
  const clippedGroup = page.getByRole("region", { name: clippedStatusName });
  const heading = clippedGroup.getByRole("heading", { level: 2 });
  const count = heading.locator(":scope > span").last();
  await expect(count).toHaveText("1");
  await expect(count).toBeVisible();
  await expectEllipsis(heading.getByText(clippedStatusName, { exact: true }));
  await expect(async () => {
    const clipped = await clippedGroup.evaluate((group) => {
      const heading = group.querySelector<HTMLElement>("h2");
      const spans = heading?.querySelectorAll<HTMLElement>("span");
      const name = spans?.[0];
      const count = spans?.[spans.length - 1];
      if (!heading || !name || !count) return null;
      const headingBounds = heading.getBoundingClientRect();
      const nameBounds = name.getBoundingClientRect();
      const countBounds = count.getBoundingClientRect();
      return {
        headingFits: heading.scrollWidth <= heading.clientWidth,
        countAfterName: countBounds.left >= nameBounds.right,
        countInsideHeading:
          countBounds.left >= headingBounds.left &&
          countBounds.right <= headingBounds.right,
        countInsideWindow:
          countBounds.left >= 0 && countBounds.right <= innerWidth,
        pageFits: document.documentElement.scrollWidth <= innerWidth,
      };
    });
    expect(clipped).toEqual({
      headingFits: true,
      countAfterName: true,
      countInsideHeading: true,
      countInsideWindow: true,
      pageFits: true,
    });
  }).toPass({ timeout: 5000 });
});
