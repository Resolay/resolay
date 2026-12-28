import type { Task, TaskDetail } from "@resolay/schema";
import { serverUrl } from "./instance.ts";
import {
  type BrowserContext,
  fetchFromItsOwnAddress,
  type Route,
} from "./test.ts";

export const details = {
  title: "Serve images from the new CDN",
  state: "open",
  draft: false,
  review: "changesRequested",
  checks: "passing",
  readAt: "2026-12-25T00:00:00.000Z",
} as const;

function readFromGitHub(task: Task & Pick<TaskDetail, "pullRequests">) {
  if (task.pullRequestCount === 0) return task;
  const pullRequests = task.pullRequests?.map((link) =>
    link.repository === "acme/web" ? { ...link, details } : link,
  );
  return { ...task, pullRequestState: details.state, pullRequests };
}

export async function readAcmeWebFromGitHub(context: BrowserContext) {
  const tasks = (url: URL) =>
    url.origin === serverUrl.origin &&
    /^\/api\/v1\/tasks(\/[^/]+)?$/.test(url.pathname);
  let mocking = true;
  await context.route(tasks, async (route: Route) => {
    if (!mocking || route.request().method() !== "GET") return route.fallback();
    const response = await fetchFromItsOwnAddress(route, context);
    const json = await response.json();
    await route.fulfill({
      response,
      json: Array.isArray(json.data)
        ? { ...json, data: json.data.map(readFromGitHub) }
        : readFromGitHub(json),
    });
  });
  return () => {
    mocking = false;
  };
}
