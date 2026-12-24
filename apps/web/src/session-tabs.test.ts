import {
  listProjectsRoute,
  logoutRoute,
  problemCatalog,
  problemMediaType,
  problemType,
  updateWorkspaceRoute,
} from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, type Mock, test, vi } from "vitest";
import { savedAnswerHeader } from "./offline.ts";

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
  createAppRouter: () => {
    window.addEventListener("beforeunload", (event) => event.preventDefault(), {
      capture: true,
    });
    return { invalidate: vi.fn() };
  },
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
const hopper = {
  ...ada,
  id: "01890000-0000-7000-8000-000000000003",
  handle: "hopper",
  displayName: "Hopper",
  email: "hopper@example.test",
};
const teams = ["projects"];
const aborted = { name: "AbortError" };

const expectedUser = "Resolay-Expected-User";
const anotherPerson = {
  type: problemType("session-user-changed"),
  ...problemCatalog["session-user-changed"],
};

let requested: string[];
let pagesOf: (string | null)[];
let reported: unknown[];
let openChannels: (BroadcastChannel & { heard: unknown[] })[];
let signedIn: typeof ada;
let reload: Mock;
let replace: Mock;
let answersMayArrive: Promise<void>;
let answerOfMe: (session: typeof ada) => Response;

beforeEach(() => {
  requested = [];
  pagesOf = [];
  reported = [];
  openChannels = [];
  signedIn = grace;
  reload = vi.fn();
  replace = vi.fn();
  answersMayArrive = Promise.resolve();
  answerOfMe = (session) => Response.json(session);
  roots.length = 0;
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("document", { getElementById: () => ({}) });
  vi.stubGlobal(
    "location",
    Object.assign(new URL("https://example.test/tasks/ENG-1"), {
      reload: () => reload(),
      replace: (path: string) => replace(path),
    }),
  );
  vi.stubGlobal(
    "BroadcastChannel",
    class extends NodeBroadcastChannel {
      heard: unknown[] = [];
      constructor(name: string) {
        super(name);
        openChannels.push(this);
        super.addEventListener("message", ({ data }) => this.heard.push(data));
      }
      override addEventListener(
        type: string,
        listener: EventListener,
        options?: AddEventListenerOptions,
      ) {
        const reportErrors = (event: Event) => {
          try {
            listener(event);
          } catch (error) {
            reported.push(error);
          }
        };
        super.addEventListener(type, reportErrors, options);
      }
    },
  );
  vi.stubGlobal("fetch", async ({ method, url, headers }: Request) => {
    const { pathname } = new URL(url);
    const session = signedIn;
    const page = headers.get(expectedUser);
    requested.push(`${method} ${pathname}`);
    pagesOf.push(page);
    await answersMayArrive;
    if (page !== null && page !== session.id) {
      return Response.json(anotherPerson, {
        status: 409,
        headers: { "content-type": problemMediaType },
      });
    }
    if (method !== "GET") return new Response(null, { status: 204 });
    return pathname === "/api/v1/me"
      ? answerOfMe(session)
      : Response.json({ data: [], nextCursor: null });
  });
});

afterEach(() => {
  for (const channel of openChannels) channel.close();
  vi.unstubAllGlobals();
});

function holdAnswers(): () => void {
  let release = () => {};
  answersMayArrive = new Promise((resolve) => {
    release = resolve;
  });
  return release;
}

async function openTab() {
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  vi.resetModules();
  const app = await import("./api.ts");
  const drafts = await import("./compose-draft.ts");
  const { startOverInEveryTab } = await import("./session-tabs.ts");
  await import("./main.tsx");
  const root = roots.at(-1);
  const channel = openChannels.at(-1);
  if (root === undefined || channel === undefined) {
    throw new Error("main.tsx renders the app and opens a channel");
  }
  const tab = {
    ...app,
    ...drafts,
    ...root,
    startOverInEveryTab,
    window,
    heard: channel.heard,
  };
  tab.client.setQueryData(tab.meQuery.queryKey, ada as never);
  tab.client.setQueryData(teams, ["Ada's team"]);
  tab.keepComposeDraft(ada.id as never, {
    ...tab.emptyDraft,
    title: "Unsaved",
  });
  return tab;
}

type Tab = Awaited<ReturnType<typeof openTab>>;

const readTeams = (tab: Tab) => tab.api.request(listProjectsRoute);

const write = (tab: Tab) =>
  tab.api.request(updateWorkspaceRoute, { body: { name: "Unsaved" } });

const draftTitle = (tab: Tab) => tab.keptComposeDraft(ada.id as never).title;

const staysOpen = (tab: Tab) =>
  !tab.window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

const signIn = (tab: Tab) => tab.startOverInEveryTab("/tasks/ENG-2");

const signOut = (tab: Tab) => tab.startOverInEveryTab("/sign-in");

const untilHeard = (tab: Tab, messages: number) =>
  vi.waitFor(() => expect(tab.heard).toHaveLength(messages));

for (const [action, act, path] of [
  ["signing in", signIn, "/tasks/ENG-2"],
  ["signing out", signOut, "/sign-in"],
] as const) {
  test(`${action} in one tab reloads every other tab without its page, data and compose draft`, async () => {
    const others = [await openTab(), await openTab()];
    const tab = await openTab();
    act(tab);
    for (const other of others) {
      await untilHeard(other, 1);
      expect(other.unmount).toHaveBeenCalledTimes(1);
      expect(other.client.getQueryCache().getAll()).toEqual([]);
      expect(draftTitle(other)).toBe("");
      expect(staysOpen(other)).toBe(false);
    }
    expect(reload).toHaveBeenCalledTimes(2);
  });

  test(`${action} sends one message without personal data and loads ${path} in its own tab without its page, data and compose draft`, async () => {
    const other = await openTab();
    const tab = await openTab();
    act(tab);
    expect(replace.mock.calls).toEqual([[path]]);
    expect(tab.unmount).toHaveBeenCalledTimes(1);
    expect(tab.client.getQueryCache().getAll()).toEqual([]);
    expect(draftTitle(tab)).toBe("");
    expect(staysOpen(tab)).toBe(false);
    await expect(write(tab)).rejects.toMatchObject(aborted);
    await untilHeard(other, 1);
    expect(other.heard).toEqual(["changed"]);
    expect(tab.heard).toEqual([]);
    expect(requested).toEqual([]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test(`${action} in a tab whose cleanup throws still loads ${path} and does not ask to stay open`, async () => {
    const tab = await openTab();
    const failure = new Error("Cleanup failed");
    tab.unmount.mockImplementation(() => {
      throw failure;
    });
    expect(() => act(tab)).toThrow(failure);
    expect(replace.mock.calls).toEqual([[path]]);
    expect(staysOpen(tab)).toBe(false);
  });
}

test("a tab that loads, reads and writes tells the other tabs nothing", async () => {
  const other = await openTab();
  const tab = await openTab();
  await readTeams(tab);
  await write(tab);
  signOut(tab);
  await untilHeard(other, 1);
  expect(tab.heard).toEqual([]);
});

test("an answer that arrives after the message is dropped", async () => {
  const other = await openTab();
  const tab = await openTab();
  const release = holdAnswers();
  const read = readTeams(other);
  const written = write(other);
  const dropped = Promise.all([
    expect(read).rejects.toMatchObject(aborted),
    expect(written).rejects.toMatchObject(aborted),
  ]);
  await vi.waitFor(() => expect(requested).toHaveLength(2));
  signOut(tab);
  await untilHeard(other, 1);
  release();
  await dropped;
});

test("a request after the message is refused before it is sent", async () => {
  const other = await openTab();
  const tab = await openTab();
  signOut(tab);
  await untilHeard(other, 1);
  await expect(write(other)).rejects.toMatchObject(aborted);
  await expect(readTeams(other)).rejects.toMatchObject(aborted);
  expect(requested).toEqual([]);
});

test("several messages in a row reload a tab once", async () => {
  const other = await openTab();
  const tab = await openTab();
  signOut(tab);
  signIn(tab);
  signOut(tab);
  await untilHeard(other, 3);
  expect(other.unmount).toHaveBeenCalledTimes(1);
  expect(reload).toHaveBeenCalledTimes(1);
});

test("a document that is being replaced does not reload when it is told afterwards", async () => {
  const other = await openTab();
  const tab = await openTab();
  signOut(tab);
  await untilHeard(other, 1);
  signIn(other);
  await untilHeard(tab, 1);
  expect(replace.mock.calls).toEqual([["/sign-in"], ["/tasks/ENG-2"]]);
  expect(reload).toHaveBeenCalledTimes(1);
});

const fresh = { staleTime: 0, retry: false };

const readMe = (tab: Tab) =>
  tab.client.fetchQuery({ ...tab.meQuery, ...fresh });

const readHasPassword = (tab: Tab) =>
  tab.client.fetchQuery({ ...tab.hasPasswordQuery, ...fresh });

for (const [query, read] of [
  ["meQuery", readMe],
  ["hasPasswordQuery", readHasPassword],
] as const) {
  test(`a page stays while /me names the same person, and starts over without its page, data and compose draft before ${query} gets an answer that names another`, async () => {
    const tab = await openTab();
    await expect(readMe(tab)).resolves.toEqual(grace);
    await expect(readMe(tab)).resolves.toEqual(grace);
    expect(reload).not.toHaveBeenCalled();
    expect(tab.unmount).not.toHaveBeenCalled();
    signedIn = ada;
    await expect(read(tab)).rejects.toBeDefined();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    expect(tab.unmount).toHaveBeenCalledTimes(1);
    expect(tab.client.getQueryCache().getAll()).toEqual([]);
    expect(draftTitle(tab)).toBe("");
    expect(staysOpen(tab)).toBe(false);
    await expect(write(tab)).rejects.toMatchObject(aborted);
    expect(requested).toEqual(Array(4).fill("GET /api/v1/me"));
    expect(pagesOf).toEqual([null, grace.id, grace.id, null]);
  });
}

test("a request names the person once /me has named one", async () => {
  const tab = await openTab();
  await readTeams(tab);
  await readMe(tab);
  await readTeams(tab);
  await write(tab);
  expect(pagesOf).toEqual([null, null, grace.id, grace.id]);
});

test("a write and a read refused for another person start the page over once without its page, data and compose draft", async () => {
  const tab = await openTab();
  await readMe(tab);
  signedIn = ada;
  const release = holdAnswers();
  const dropped = Promise.all([
    expect(write(tab)).rejects.toMatchObject(aborted),
    expect(readTeams(tab)).rejects.toMatchObject(aborted),
  ]);
  await vi.waitFor(() => expect(requested).toHaveLength(3));
  release();
  await dropped;
  expect(reload).toHaveBeenCalledTimes(1);
  expect(replace).not.toHaveBeenCalled();
  expect(tab.unmount).toHaveBeenCalledTimes(1);
  expect(tab.client.getQueryCache().getAll()).toEqual([]);
  expect(draftTitle(tab)).toBe("");
  expect(staysOpen(tab)).toBe(false);
  await expect(write(tab)).rejects.toMatchObject(aborted);
  expect(requested).toEqual([
    "GET /api/v1/me",
    "PATCH /api/v1/workspace",
    "GET /api/v1/projects",
    "GET /api/v1/me",
    "GET /api/v1/me",
  ]);
  expect(pagesOf).toEqual([null, grace.id, grace.id, null, null]);
});

test("a refusal that arrives when the session is the shown person's again fails the request and leaves the page, its data and its compose draft", async () => {
  const tab = await openTab();
  await readMe(tab);
  signedIn = ada;
  const release = holdAnswers();
  const refused = expect(write(tab)).rejects.toMatchObject({
    slug: "session-user-changed",
  });
  await vi.waitFor(() => expect(requested).toHaveLength(2));
  signedIn = grace;
  release();
  await refused;
  expect(requested.at(-1)).toBe("GET /api/v1/me");
  expect(reload).not.toHaveBeenCalled();
  expect(tab.unmount).not.toHaveBeenCalled();
  expect(tab.client.getQueryData(teams)).toEqual(["Ada's team"]);
  expect(draftTitle(tab)).toBe("Unsaved");
  expect(staysOpen(tab)).toBe(true);
  await write(tab);
  expect(requested.at(-1)).toBe("PATCH /api/v1/workspace");
});

test("two refusals whose questions to /me name different people start the page over once", async () => {
  const tab = await openTab();
  await readMe(tab);
  signedIn = ada;
  const refuseTheWrite = holdAnswers();
  const written = expect(write(tab)).rejects.toMatchObject(aborted);
  await vi.waitFor(() => expect(requested).toHaveLength(2));
  const refuseTheRead = holdAnswers();
  const read = expect(readTeams(tab)).rejects.toMatchObject(aborted);
  await vi.waitFor(() => expect(requested).toHaveLength(3));
  const answerBothQuestions = holdAnswers();
  refuseTheWrite();
  await vi.waitFor(() => expect(requested).toHaveLength(4));
  signedIn = hopper;
  refuseTheRead();
  await vi.waitFor(() => expect(requested).toHaveLength(5));
  answerBothQuestions();
  await Promise.all([written, read]);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(tab.unmount).toHaveBeenCalledTimes(1);
});

test.each<[string, (session: typeof ada) => Response]>([
  [
    "is a saved answer",
    (session) =>
      Response.json(session, { headers: { [savedAnswerHeader]: "network" } }),
  ],
  ["is 401", () => new Response(null, { status: 401 })],
  ["cannot be read", () => new Response("<html>")],
  ["names nobody", () => Response.json({ kind: "human" })],
  ["is null", () => Response.json(null)],
  [
    "fails at the network",
    () => {
      throw new TypeError("Failed to fetch");
    },
  ],
])(
  "a refusal fails the request and leaves the page when the answer of /me %s",
  async (_, answer) => {
    const tab = await openTab();
    await readMe(tab);
    signedIn = ada;
    answerOfMe = answer;
    await expect(write(tab)).rejects.toMatchObject({
      slug: "session-user-changed",
    });
    expect(requested.at(-1)).toBe("GET /api/v1/me");
    expect(reload).not.toHaveBeenCalled();
    expect(tab.unmount).not.toHaveBeenCalled();
    expect(draftTitle(tab)).toBe("Unsaved");
  },
);

test("signing out names no person, so it ends the session that the browser holds", async () => {
  const tab = await openTab();
  await readMe(tab);
  signedIn = ada;
  await tab.api.request(logoutRoute);
  expect(requested.at(-1)).toBe("POST /api/v1/auth/logout");
  expect(pagesOf).toEqual([null, null]);
  expect(reload).not.toHaveBeenCalled();
});

test("a tab whose cleanup throws still reloads and does not ask to stay open", async () => {
  const other = await openTab();
  const tab = await openTab();
  const failure = new Error("Cleanup failed");
  other.unmount.mockImplementation(() => {
    throw failure;
  });
  signOut(tab);
  await untilHeard(other, 1);
  expect(reported).toEqual([failure]);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(staysOpen(other)).toBe(false);
});
