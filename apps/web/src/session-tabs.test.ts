import { listProjectsRoute, updateWorkspaceRoute } from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const NodeBroadcastChannel = BroadcastChannel;
const roots: { unmount: () => void; client: QueryClient }[] = [];

vi.mock("react-dom/client", () => ({
  createRoot: () => {
    const root = { unmount: vi.fn(), client: undefined as never };
    return {
      unmount: root.unmount,
      render: (app: ReactElement<{ children: ReactElement }>) => {
        const { client } = app.props.children.props as { client: QueryClient };
        roots.push(Object.assign(root, { client }));
      },
    };
  },
}));
vi.mock("./router.tsx", () => ({
  createAppRouter: () => ({ invalidate: vi.fn() }),
}));

const ada = {
  id: "01890000-0000-7000-8000-000000000001",
  kind: "human",
  role: "member",
  handle: "ada",
  displayName: "Ada",
  email: "ada@example.test",
  breakGlass: false,
  createdAt: "2026-01-01T00:00:00Z",
  deactivatedAt: null,
  scopes: [],
  projects: [],
  hasPassword: true,
};
const grace = {
  ...ada,
  id: "01890000-0000-7000-8000-000000000002",
  handle: "grace",
  displayName: "Grace",
  email: "grace@example.test",
};
const teams = ["projects"];

let signedIn: typeof ada | null;
let requested: string[];
let reloads: number;
let openChannels: BroadcastChannel[];
let answered: Promise<void>;

const noAnswerYet = new Promise<void>(() => {});
const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

beforeEach(() => {
  signedIn = ada;
  requested = [];
  reloads = 0;
  openChannels = [];
  answered = Promise.resolve();
  roots.length = 0;
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("document", { getElementById: () => ({}) });
  vi.stubGlobal(
    "location",
    Object.assign(new URL("https://example.test/tasks/ENG-1"), {
      reload: () => {
        reloads += 1;
      },
    }),
  );
  vi.stubGlobal(
    "BroadcastChannel",
    class extends NodeBroadcastChannel {
      constructor(name: string) {
        super(name);
        openChannels.push(this);
      }
    },
  );
  vi.stubGlobal("fetch", async ({ method, url }: Request) => {
    const { pathname } = new URL(url);
    requested.push(`${method} ${pathname}`);
    const caller = signedIn;
    await answered;
    return caller === null
      ? Response.json(
          {
            type: "urn:resolay:problem:unauthenticated",
            title: "Sign in",
            status: 401,
          },
          {
            status: 401,
            headers: { "content-type": "application/problem+json" },
          },
        )
      : Response.json(caller);
  });
});

afterEach(() => {
  for (const channel of openChannels) channel.close();
  vi.unstubAllGlobals();
});

async function openTab(shows: typeof ada | null = signedIn) {
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  vi.resetModules();
  const app = await import("./api.ts");
  await import("./main.tsx");
  const root = roots.at(-1);
  if (root === undefined) throw new Error("main.tsx renders the app");
  if (shows !== null) {
    root.client.setQueryData(app.meQuery.queryKey, shows as never);
    root.client.setQueryData(teams, [`${shows.displayName}'s team`]);
  }
  await settled();
  return { ...app, ...root, window };
}

type Tab = Awaited<ReturnType<typeof openTab>>;

function expectStartedOver(tab: Tab) {
  expect(tab.client.getQueryCache().getAll()).toEqual([]);
  expect(tab.unmount).toHaveBeenCalled();
  expect(reloads).toBe(1);
}

function expectUntouched(tab: Tab) {
  expect(tab.client.getQueryData(teams)).toEqual(["Ada's team"]);
  expect(tab.unmount).not.toHaveBeenCalled();
}

function signInAsGrace(tab: Tab) {
  signedIn = grace;
  tab.startSession(tab.client, grace as never);
}

const readTeams = (tab: Tab) =>
  tab.client.fetchQuery({
    queryKey: teams,
    queryFn: () => tab.api.request(listProjectsRoute),
    staleTime: 0,
  });

test("signing in as another person starts every other tab over before the server answers", async () => {
  const other = await openTab();
  const tab = await openTab();
  answered = noAnswerYet;
  signInAsGrace(tab);
  await settled();
  expectStartedOver(other);
  expect(tab.unmount).not.toHaveBeenCalled();
  expect(tab.client.getQueryData(tab.meQuery.queryKey)).toMatchObject(grace);
});

test("signing out starts every other tab over before the server answers", async () => {
  const other = await openTab();
  const tab = await openTab();
  answered = noAnswerYet;
  signedIn = null;
  tab.endSession(tab.client);
  await settled();
  expectStartedOver(other);
  expect(tab.unmount).not.toHaveBeenCalled();
});

test("an answer that arrives after the session changed in another tab stays out of the cache", async () => {
  const other = await openTab();
  const tab = await openTab();
  let answer = () => {};
  answered = new Promise((resolve) => {
    answer = resolve;
  });
  const late = readTeams(other).catch(() => {});
  await vi.waitFor(() => expect(requested).toContain("GET /api/v1/projects"));
  signInAsGrace(tab);
  await settled();
  answer();
  await late;
  await settled();
  expectStartedOver(other);
});

test("a tab that starts over neither sends the first person's writes for the next one nor asks to stay open", async () => {
  const other = await openTab();
  const tab = await openTab();
  vi.stubGlobal("window", other.window);
  signInAsGrace(tab);
  await settled();
  await expect(
    other.api.request(updateWorkspaceRoute, { body: { name: "Unsaved" } }),
  ).rejects.toThrow();
  expect(requested.filter((sent) => !sent.startsWith("GET"))).toEqual([]);
  other.window.addEventListener("beforeunload", (event) =>
    event.preventDefault(),
  );
  const leaving = new Event("beforeunload", { cancelable: true });
  expect(other.window.dispatchEvent(leaving)).toBe(true);
});

test("only a page restored from the back/forward cache starts over when it is shown", async () => {
  const tab = await openTab();
  const shown = (persisted: boolean) =>
    tab.window.dispatchEvent(
      Object.assign(new Event("pageshow"), { persisted }),
    );
  shown(false);
  expectUntouched(tab);
  shown(true);
  expectStartedOver(tab);
});

for (const [who, person] of [
  ["another person", grace],
  ["nobody", null],
] as const) {
  test(`a page that loads with ${who} signed in starts over a tab that shows the first person`, async () => {
    const other = await openTab();
    signedIn = person;
    await openTab();
    expectStartedOver(other);
  });
}

test("a page that loads with the same person signed in leaves the other tab as it is", async () => {
  const other = await openTab();
  requested = [];
  await openTab();
  expect(requested).toEqual(["GET /api/v1/me"]);
  expectUntouched(other);
});

test("a tab keeps its data when it cannot read who is signed in", async () => {
  const other = await openTab();
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  await openTab(ada);
  expectUntouched(other);
});

test("a tab that finds the session ended lets the other tab find out too", async () => {
  const other = await openTab();
  const tab = await openTab();
  signedIn = null;
  await expect(readTeams(tab)).rejects.toThrow();
  await settled();
  expectStartedOver(other);
  expect(tab.unmount).not.toHaveBeenCalled();
});

test("tabs that start over do not start each other over again", async () => {
  await openTab();
  await openTab();
  const tab = await openTab();
  vi.stubGlobal(
    "location",
    Object.assign(new URL("https://example.test/tasks/ENG-1"), {
      reload: () => {
        reloads += 1;
        void openTab();
      },
    }),
  );
  signInAsGrace(tab);
  await settled();
  await settled();
  await settled();
  expect(reloads).toBe(2);
  expect(roots).toHaveLength(5);
  expect(tab.unmount).not.toHaveBeenCalled();
});
