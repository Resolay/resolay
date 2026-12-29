import type { ListedTask, ProjectKey } from "@resolay/schema";
import { QueryClient } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import {
  everyActorQuery,
  handOverTeam,
  labelsQuery,
  membersQuery,
  projectTasksQuery,
  statusesQuery,
  viewPreferencesQuery,
} from "./api.ts";
import { confirmThePerson, replaceSession } from "./session-tabs.ts";

const origin = "https://resolay.example.test";
const key = "GAR" as ProjectKey;
const view = { viewType: "allTasks", project: key } as const;
const list = projectTasksQuery(key, "priority");

function teamPage() {
  const postMessage = vi.fn();
  const controller = { postMessage };
  vi.stubGlobal("navigator", { onLine: true, serviceWorker: { controller } });
  vi.stubGlobal("location", { href: `${origin}/`, origin });
  const asked: string[] = [];
  vi.stubGlobal("fetch", async ({ url }: Request) => {
    asked.push(url.replace(origin, ""));
    return Response.json({ data: [], nextCursor: null });
  });
  confirmThePerson("ada");
  const client = new QueryClient();
  return { asked, client, postMessage };
}

test("the page hands over its list and what it needs to open under the addresses that it asks for", async () => {
  const { asked, client, postMessage } = teamPage();
  const before = Date.now();
  await client.fetchQuery(list);
  await client.fetchQuery(viewPreferencesQuery(view));
  await client.fetchQuery(statusesQuery(key));
  await client.fetchQuery(membersQuery(key));
  await client.fetchQuery(everyActorQuery);
  await client.fetchQuery(labelsQuery(key));

  handOverTeam(client, view, "priority");

  expect(postMessage).toHaveBeenCalledOnce();
  const message = postMessage.mock.calls[0]?.[0];
  expect(message).toMatchObject({ team: "GAR", person: "ada" });
  expect(message.began).toBeGreaterThanOrEqual(before);
  const handed = [...message.shown, ...message.needed];
  expect(handed.map(([url]) => url)).toEqual(asked);
  expect(handed.map(([, answer]) => answer)).toEqual(asked.map(() => []));
});

test("the page hands over a list of 2,000 tasks, and removes only the matching list when it grows longer", async () => {
  const { client, postMessage } = teamPage();
  await client.fetchQuery(list);
  const handOverRows = (length: number) => {
    const row = { title: "Dig", archivedAt: null } as ListedTask;
    client.setQueryData(list.queryKey, [
      ...Array(length).fill(row),
      { ...row, archivedAt: "2026-12-01T00:00:00Z" },
    ]);
    handOverTeam(client, view, "priority");
    return postMessage.mock.lastCall?.[0];
  };

  const [url, rows] = handOverRows(2000).shown[0];
  expect(rows).toHaveLength(2000);
  expect(handOverRows(2001).shown[0]).toEqual([url, null]);
});

test("the page keeps a list to itself that it has not read, or read in an earlier session", async () => {
  const { client, postMessage } = teamPage();
  handOverTeam(client, view, "priority");
  await client.fetchQuery(list);
  replaceSession();

  handOverTeam(client, view, "priority");

  expect(postMessage).not.toHaveBeenCalled();
});

test.each(["activeTasks", "backlog"] as const)(
  "the %s snapshot uses its own request address and keeps All intact",
  async (viewType) => {
    const { asked, client, postMessage } = teamPage();
    const narrow = projectTasksQuery(
      key,
      "priority",
      false,
      undefined,
      viewType,
    );
    await client.fetchQuery(list);
    await client.fetchQuery(narrow);
    const rows = [{ title: "Dig", archivedAt: null } as ListedTask];
    client.setQueryData(narrow.queryKey, rows);
    handOverTeam(client, { project: key, viewType }, "priority");
    expect(asked[1]).toContain("statusType=");
    expect(postMessage.mock.lastCall?.[0].shown[0]).toEqual([asked[1], rows]);
    expect(client.getQueryData(list.queryKey)).toEqual([]);
  },
);
