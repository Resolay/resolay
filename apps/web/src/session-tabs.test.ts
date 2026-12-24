import { listProjectsRoute, updateWorkspaceRoute } from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, type Mock, test, vi } from "vitest";

const NodeBroadcastChannel = BroadcastChannel;
const roots: { unmount: Mock; client: QueryClient }[] = [];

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
let answersAreSaved: boolean;
let requested: string[];
let meAnswers: number;
let reload: Mock;
let openChannels: BroadcastChannel[];
let held: Promise<void>;

const noAnswerYet = new Promise<void>(() => {});

beforeEach(() => {
  signedIn = ada;
  answersAreSaved = false;
  requested = [];
  meAnswers = 0;
  reload = vi.fn();
  openChannels = [];
  held = Promise.resolve();
  roots.length = 0;
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("document", { getElementById: () => ({}) });
  vi.stubGlobal(
    "location",
    Object.assign(new URL("https://example.test/tasks/ENG-1"), {
      reload: () => reload(),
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
    const response = answer(pathname);
    await held;
    if (pathname === "/api/v1/me") meAnswers += 1;
    return response;
  });
});

afterEach(() => {
  for (const channel of openChannels) channel.close();
  vi.unstubAllGlobals();
});

function answer(pathname: string): Response {
  if (signedIn === null) {
    return Response.json(
      {
        type: "urn:resolay:problem:unauthenticated",
        title: "Sign in",
        status: 401,
      },
      {
        status: 401,
        headers: { "content-type": "application/problem+json" },
      },
    );
  }
  return Response.json(
    pathname === "/api/v1/me" ? signedIn : { data: [], nextCursor: null },
    answersAreSaved ? { headers: { "resolay-saved-answer": "server" } } : {},
  );
}

function holdAnswers(): () => void {
  let release = () => {};
  held = new Promise((resolve) => {
    release = resolve;
  });
  return release;
}

async function loadTab() {
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  vi.resetModules();
  const app = await import("./api.ts");
  await import("./main.tsx");
  const root = roots.at(-1);
  if (root === undefined) throw new Error("main.tsx renders the app");
  return { ...app, ...root, window };
}

type Tab = Awaited<ReturnType<typeof loadTab>>;

const readMe = (tab: Tab) =>
  tab.client.fetchQuery({ ...tab.meQuery, staleTime: 0, retry: false });

const readTeams = (tab: Tab) =>
  tab.client.fetchQuery({
    queryKey: ["read-teams"],
    queryFn: () => tab.api.request(listProjectsRoute),
    staleTime: 0,
  });

const write = (tab: Tab) =>
  tab.api.request(updateWorkspaceRoute, { body: { name: "Unsaved" } });

async function openTab() {
  const answersBefore = meAnswers;
  const otherTabs = openChannels.length;
  const tab = await loadTab();
  await readMe(tab);
  tab.client.setQueryData(teams, [`${signedIn?.displayName}'s team`]);
  await vi.waitFor(() => expect(meAnswers).toBe(answersBefore + otherTabs + 1));
  return tab;
}

function show(tab: Tab, persisted: boolean) {
  tab.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
}

async function untilStartedOver(tab: Tab) {
  await vi.waitFor(() => expect(tab.unmount).toHaveBeenCalled());
  expect(tab.client.getQueryCache().getAll()).toEqual([]);
  expect(reload).toHaveBeenCalled();
}

async function expectUntouched(tab: Tab) {
  await readTeams(tab);
  expect(tab.client.getQueryData(teams)).toEqual(["Ada's team"]);
  expect(tab.unmount).not.toHaveBeenCalled();
}

function signInAsGrace(tab: Tab) {
  signedIn = grace;
  tab.startSession(tab.client, grace as never);
}

test("signing in as another person starts every other tab over before the server answers", async () => {
  const other = await openTab();
  const tab = await openTab();
  held = noAnswerYet;
  signInAsGrace(tab);
  await untilStartedOver(other);
  expect(tab.unmount).not.toHaveBeenCalled();
  expect(tab.client.getQueryData(tab.meQuery.queryKey)).toMatchObject(grace);
});

test("signing out starts every other tab over before the server answers", async () => {
  const other = await openTab();
  const tab = await openTab();
  held = noAnswerYet;
  signedIn = null;
  tab.endSession(tab.client);
  await untilStartedOver(other);
  expect(tab.unmount).not.toHaveBeenCalled();
});

test("the tab a person signs in to belongs to that person", async () => {
  const tab = await openTab();
  signInAsGrace(tab);
  expect(await readMe(tab)).toMatchObject({ id: grace.id });
  expect(tab.unmount).not.toHaveBeenCalled();
});

test("the tab a person signs out of belongs to nobody", async () => {
  const tab = await openTab();
  signedIn = null;
  tab.endSession(tab.client);
  await expect(readMe(tab)).rejects.toThrow("Sign in");
  expect(tab.unmount).not.toHaveBeenCalled();
});

test("an answer that arrives after the session changed in another tab is refused", async () => {
  const other = await openTab();
  const tab = await openTab();
  const release = holdAnswers();
  const late = Promise.all([
    expect(readTeams(other)).rejects.toThrow(),
    expect(other.api.request(listProjectsRoute)).rejects.toThrow(),
  ]);
  await vi.waitFor(() => expect(requested).toContain("GET /api/v1/projects"));
  signInAsGrace(tab);
  await untilStartedOver(other);
  release();
  await late;
  await untilStartedOver(other);
});

test("a tab that starts over neither sends the first person's writes for the next one nor asks to stay open", async () => {
  const other = await openTab();
  const tab = await openTab();
  vi.stubGlobal("window", other.window);
  signInAsGrace(tab);
  await untilStartedOver(other);
  await expect(write(other)).rejects.toThrow();
  expect(requested.filter((sent) => !sent.startsWith("GET"))).toEqual([]);
  other.window.addEventListener("beforeunload", (event) =>
    event.preventDefault(),
  );
  const leaving = new Event("beforeunload", { cancelable: true });
  expect(other.window.dispatchEvent(leaving)).toBe(true);
});

for (const [who, person] of [
  ["another person", grace],
  ["nobody", null],
] as const) {
  test(`a page that loads with ${who} signed in starts over a tab that shows the first person`, async () => {
    const other = await openTab();
    signedIn = person;
    await loadTab();
    await untilStartedOver(other);
  });

  test(`a page restored from the back/forward cache with ${who} signed in starts over`, async () => {
    const tab = await openTab();
    signedIn = person;
    show(tab, true);
    await untilStartedOver(tab);
  });

  test(`a tab whose own refetch finds ${who} signed in starts over`, async () => {
    const tab = await openTab();
    signedIn = person;
    await expect(readMe(tab)).rejects.toThrow();
    await untilStartedOver(tab);
  });
}

test("a page restored from the back/forward cache with the same person signed in keeps its page", async () => {
  const tab = await openTab();
  requested = [];
  show(tab, false);
  await expectUntouched(tab);
  expect(requested).toEqual(["GET /api/v1/projects"]);
  show(tab, true);
  await vi.waitFor(() => expect(meAnswers).toBe(2));
  await expectUntouched(tab);
});

test("a page that loads with the same person signed in leaves the other tab as it is", async () => {
  const other = await openTab();
  await openTab();
  await expectUntouched(other);
});

for (const first of ["first read", "check"]) {
  test(`a check during the first read finds the change when the ${first} is answered first`, async () => {
    const other = await loadTab();
    const releaseFirstRead = holdAnswers();
    const firstRead = readMe(other).catch(() => {});
    await vi.waitFor(() => expect(requested).toHaveLength(1));
    signedIn = grace;
    const releaseCheck = holdAnswers();
    await loadTab();
    await vi.waitFor(() => expect(requested).toHaveLength(2));
    const [release, releaseNext] =
      first === "check"
        ? [releaseCheck, releaseFirstRead]
        : [releaseFirstRead, releaseCheck];
    release();
    await vi.waitFor(() => expect(meAnswers).toBe(1));
    releaseNext();
    await firstRead;
    await untilStartedOver(other);
  });
}

for (const [what, send] of [
  ["read", readTeams],
  ["write", write],
  ["read of the person", readMe],
] as const) {
  test(`a 401 for a ${what} starts over the tab and every other tab`, async () => {
    const other = await openTab();
    const tab = await openTab();
    signedIn = null;
    await expect(send(tab)).rejects.toThrow();
    await untilStartedOver(tab);
    await untilStartedOver(other);
  });

  test(`a 401 for a ${what} starts over the only tab`, async () => {
    const tab = await openTab();
    signedIn = null;
    await expect(send(tab)).rejects.toThrow();
    await untilStartedOver(tab);
  });
}

for (const saved of [ada, grace]) {
  test(`a saved answer that names ${saved.displayName} leaves the decision to the next live answer`, async () => {
    const tab = await openTab();
    signedIn = saved;
    answersAreSaved = true;
    show(tab, true);
    await vi.waitFor(() => expect(meAnswers).toBe(2));
    await expectUntouched(tab);
    signedIn = grace;
    answersAreSaved = false;
    await expect(readMe(tab)).rejects.toThrow();
    await untilStartedOver(tab);
  });
}

test("a page that opened with a saved answer starts over when a live answer names another person", async () => {
  answersAreSaved = true;
  const tab = await openTab();
  signedIn = grace;
  answersAreSaved = false;
  await expect(readMe(tab)).rejects.toThrow();
  await untilStartedOver(tab);
});

for (const [why, fail] of [
  ["the server fails", async () => new Response(null, { status: 503 })],
  ["the network fails", () => Promise.reject(new TypeError("Failed"))],
] as const) {
  test(`a tab keeps its page when ${why} during a check`, async () => {
    const tab = await openTab();
    const answering = fetch;
    const failing = vi.fn(fail);
    vi.stubGlobal("fetch", failing);
    show(tab, true);
    await vi.waitFor(() => expect(failing).toHaveBeenCalled());
    vi.stubGlobal("fetch", answering);
    await expectUntouched(tab);
  });
}

test("a tab reloads when its cleanup fails", async () => {
  const tab = await openTab();
  tab.unmount.mockImplementation(() => {
    throw new Error("Cleanup failed");
  });
  signedIn = grace;
  show(tab, true);
  await vi.waitFor(() => expect(reload).toHaveBeenCalled());
});

test("tabs that start over do not start each other over again", async () => {
  await openTab();
  await openTab();
  const tab = await openTab();
  const restarted: Promise<Tab>[] = [];
  let previous: Promise<unknown> = Promise.resolve();
  reload.mockImplementation(() => {
    const next = previous.then(async () => {
      const again = await loadTab();
      await readMe(again);
      return again;
    });
    previous = next;
    restarted.push(next);
  });
  signInAsGrace(tab);
  await vi.waitFor(() => expect(restarted).toHaveLength(2));
  for (const again of [...(await Promise.all(restarted)), tab]) {
    await readMe(again);
    expect(again.unmount).not.toHaveBeenCalled();
  }
  expect(reload).toHaveBeenCalledTimes(2);
});

test("signed-out tabs do not answer each other's checks", async () => {
  signedIn = null;
  const heard: unknown[] = [];
  const channel = new BroadcastChannel("resolay-session");
  channel.addEventListener("message", ({ data }) => heard.push(data));
  await loadTab();
  const tab = await loadTab();
  await vi.waitFor(() => expect(meAnswers).toBe(1));
  await expect(readMe(tab)).rejects.toThrow("Sign in");
  tab.endSession(tab.client);
  await vi.waitFor(() => expect(heard).toContain("changed"));
  expect(heard).toEqual(["check", "check", "changed"]);
});
