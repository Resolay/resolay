import { randomBytes } from "node:crypto";
import {
  type ActivityEntry,
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  type Notification,
  type Task,
  type TimelineItem,
  updateTaskRoute,
} from "@resolay/schema";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Route, test } from "./test.ts";

const url = "https://github.com/acme/web/pull/128";
const byServer = { kind: "system", name: "System" } as const;

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`at ${viewport.width} pixels a change by the server names Resolay and a draft pull request shows as a draft`, async ({
    page,
    context,
  }) => {
    const { api } = await workspace();
    const key = `S${randomBytes(3).toString("hex").toUpperCase()}`;
    const project = await api.request(createProjectRoute, {
      body: { key, name: `Server ${key}` },
    });
    const reader = await newReader(api, project);
    const { data: statuses } = await api.request(listStatusesRoute, {
      params: { key },
    });
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: "Print faster",
        assigneeId: reader.user.id,
        pullRequests: [{ url }],
      },
    });
    const started = statuses.find(({ id }) => id === task.statusId);
    const done = statuses.find(({ type }) => type === "completed");
    await api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { statusId: done?.id },
    });

    const patch = <Item>(path: RegExp, change: (item: Item) => Item) =>
      context.route(
        (at) => path.test(at.pathname),
        async (route: Route) => {
          const response = await fetchFromItsOwnAddress(route, context);
          const json = await response.json();
          await route.fulfill({
            response,
            json: { ...json, data: json.data.map(change) },
          });
        },
      );
    await patch<TimelineItem>(/\/timeline$/, (item) =>
      item.kind === "change" && item.change.changes.statusId?.from
        ? {
            ...item,
            change: {
              ...item.change,
              byServer: true,
              changes: {
                ...item.change.changes,
                pullRequest: { from: url, to: url, stage: "merged" },
              },
            },
          }
        : item,
    );
    await patch<ActivityEntry>(/^\/api\/v1\/activity$/, (entry) =>
      entry.kind === "change" && entry.changes.statusId
        ? { ...entry, actor: { ...entry.actor, ...byServer } }
        : entry,
    );
    await patch<Notification>(/^\/api\/v1\/notifications$/, (item) => ({
      ...item,
      actor: null,
      status: done,
      pullRequest: { url, repository: "acme/web", number: 128 },
    }));
    await patch<Task>(/^\/api\/v1\/tasks$/, (each) => ({
      ...each,
      pullRequestState: "open",
      pullRequestDraft: true,
    }));

    await page.setViewportSize(viewport);
    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${task.identifier}`);
    const history = page.getByRole("region", { name: "Activity" });
    const move = history.getByRole("listitem").filter({ hasText: "because" });
    await expect(move).toContainText(
      `Resolay moved the task from ${started?.name} to ${done?.name} because acme/web#128 was merged`,
    );
    await expect(
      move.getByRole("link", { name: "acme/web#128" }),
    ).toHaveAttribute("href", url);
    await expectNoHorizontalScroll(page);

    await page.goto("/activity");
    await expect(
      page
        .getByRole("list", { name: "Activity entries" })
        .getByRole("listitem")
        .filter({ hasText: "changed status" }),
    ).toContainText("Resolay changed status");

    await page.goto("/inbox");
    await expect(
      page.getByText(`Resolay moved it to ${done?.name} · acme/web#128`),
    ).toBeVisible();
    await expectNoHorizontalScroll(page);

    for (const view of ["list", "board"]) {
      await page.goto(`/teams/${key}?view=${view}`);
      await expect(
        page.getByRole("link", { name: task.identifier }),
      ).toHaveAccessibleDescription(/1 pull request, draft/);
    }
  });
}
