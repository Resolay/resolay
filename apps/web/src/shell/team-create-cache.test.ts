import type { Project } from "@resolay/schema";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { meQuery, projectsQuery } from "../api.ts";
import { recordCreatedTeam } from "../pending-teams.ts";
import {
  loadCurrentTeams,
  showCreatedTeam,
  teamCreateSession,
} from "./team-create-cache.ts";

const team = { id: "team", key: "TEAM", name: "Team" } as Project;
const secondTeam = { id: "second", key: "SECOND", name: "Second" } as Project;

afterEach(() => vi.unstubAllGlobals());

test("a saved team list is not accepted as a current server list", async () => {
  vi.stubGlobal("location", {
    href: "https://resolay.example.test/",
    origin: "https://resolay.example.test",
  });
  vi.stubGlobal("navigator", {
    onLine: true,
    serviceWorker: { controller: {} },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [], nextCursor: null }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "resolay-saved-answer": "server",
          },
        }),
    ),
  );
  await expect(loadCurrentTeams()).rejects.toThrow("Saved team list");
});

test("a saved list after an account change does not restore the previous user's created team", async () => {
  vi.stubGlobal("location", {
    href: "https://resolay.example.test/",
    origin: "https://resolay.example.test",
  });
  vi.stubGlobal("navigator", {
    onLine: true,
    serviceWorker: { controller: {} },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { data: [], nextCursor: null },
        { headers: { "resolay-saved-answer": "server" } },
      ),
    ),
  );
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  client.setQueryData(projectsQuery.queryKey, [team]);
  recordCreatedTeam(client, team.id);
  client.setQueryData(meQuery.queryKey, { id: "second" } as never);
  expect(await client.fetchQuery(projectsQuery)).toEqual([]);
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  client.setQueryData(projectsQuery.queryKey, [team]);
  expect(await client.fetchQuery(projectsQuery)).toEqual([]);
});

test("a saved list does not restore a removed team that this tab did not create", async () => {
  vi.stubGlobal("location", {
    href: "https://resolay.example.test/",
    origin: "https://resolay.example.test",
  });
  vi.stubGlobal("navigator", {
    onLine: true,
    serviceWorker: { controller: {} },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { data: [], nextCursor: null },
        { headers: { "resolay-saved-answer": "server" } },
      ),
    ),
  );
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  client.setQueryData(projectsQuery.queryKey, [team]);
  expect(await client.fetchQuery(projectsQuery)).toEqual([]);
});

test("a cold start reads a team list that was saved without a visibility as private teams, keeps a saved visibility, and refuses a current list without one", async () => {
  vi.stubGlobal("location", {
    href: "https://resolay.example.test/",
    origin: "https://resolay.example.test",
  });
  vi.stubGlobal("navigator", {
    onLine: false,
    serviceWorker: { controller: {} },
  });
  const savedEarlier = {
    id: "00000000-0000-4000-8000-000000000001",
    key: "OLD",
    name: "Saved by an earlier version",
    agentGuidance: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    myRole: "member",
  };
  const savedNow = {
    ...savedEarlier,
    id: "00000000-0000-4000-8000-000000000002",
    key: "NEW",
    visibility: "public",
  };
  const page = { data: [savedEarlier, savedNow], nextCursor: null };
  for (const reason of ["network", "server"]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(page, { headers: { "resolay-saved-answer": reason } }),
      ),
    );
    expect(await new QueryClient().fetchQuery(projectsQuery)).toEqual([
      { ...savedEarlier, visibility: "private" },
      savedNow,
    ]);
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(page)),
  );
  await expect(new QueryClient().fetchQuery(projectsQuery)).rejects.toThrow();
});

test("mixed current and saved pages do not restore a removed team", async () => {
  vi.stubGlobal("location", {
    href: "https://resolay.example.test/",
    origin: "https://resolay.example.test",
  });
  vi.stubGlobal("navigator", {
    onLine: true,
    serviceWorker: { controller: {} },
  });
  const firstPage = Array.from({ length: 200 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    key: `T${index}`,
    name: `Team ${index}`,
    agentGuidance: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    visibility: "private",
    myRole: "member",
  }));
  const lastTeam = {
    ...firstPage[0],
    id: "00000000-0000-4000-8000-000000000200",
    key: "T200",
    name: "Team 200",
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ data: firstPage, nextCursor: "next" }),
    )
    .mockResolvedValueOnce(
      Response.json(
        { data: [lastTeam], nextCursor: null },
        { headers: { "resolay-saved-answer": "server" } },
      ),
    );
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  client.setQueryData(projectsQuery.queryKey, [team]);
  expect(await client.fetchQuery(projectsQuery)).toEqual([
    ...firstPage,
    lastTeam,
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("a standard observer keeps the created team through saved list responses", async () => {
  vi.stubGlobal("location", {
    href: "https://resolay.example.test/",
    origin: "https://resolay.example.test",
  });
  vi.stubGlobal("navigator", {
    onLine: true,
    serviceWorker: { controller: {} },
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch = vi.fn(async () => {
    if (fetch.mock.calls.length === 1) await held;
    return new Response(JSON.stringify({ data: [], nextCursor: null }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...(fetch.mock.calls.length <= 2
          ? { "resolay-saved-answer": "server" }
          : {}),
      },
    });
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
  });
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  showCreatedTeam(client, team, teamCreateSession(client), () => {});
  const pending = client
    .getQueryCache()
    .find({ queryKey: projectsQuery.queryKey })?.promise;
  expect(pending).toBeDefined();
  const observer = new QueryObserver(client, projectsQuery);
  const unsubscribe = observer.subscribe(() => {});
  release();
  await expect(pending).rejects.toThrow("Saved team list");
  expect(fetch).toHaveBeenCalledOnce();
  expect(client.getQueryData(projectsQuery.queryKey)).toEqual([team]);
  await observer.refetch();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(projectsQuery.queryKey)).toEqual([team]);
  await observer.refetch();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(client.getQueryData(projectsQuery.queryKey)).toEqual([]);
  unsubscribe();
});

test("an older creation refresh cannot replace the newer team list", async () => {
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  client.setQueryData(projectsQuery.queryKey, [
    { ...team, id: "old", key: "OLD" } as Project,
  ]);
  let resolveFirst!: (teams: Project[]) => void;
  let resolveSecond!: (teams: Project[]) => void;
  const first = new Promise<Project[]>((resolve) => {
    resolveFirst = resolve;
  });
  const second = new Promise<Project[]>((resolve) => {
    resolveSecond = resolve;
  });
  showCreatedTeam(
    client,
    team,
    teamCreateSession(client),
    () => {},
    () => first,
  );
  showCreatedTeam(
    client,
    secondTeam,
    teamCreateSession(client),
    () => {},
    () => second,
  );
  resolveSecond([team, secondTeam]);
  await vi.waitFor(() =>
    expect(client.getQueryData(projectsQuery.queryKey)).toEqual([
      team,
      secondTeam,
    ]),
  );
  resolveFirst([team]);
  await first;
  await vi.waitFor(() =>
    expect(client.getQueryData(projectsQuery.queryKey)).toEqual([
      team,
      secondTeam,
    ]),
  );
});

test("a stalled team members request does not delay navigation or trigger another request", async () => {
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  let release!: () => void;
  const request = vi.fn(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise<string>((resolve, reject) => {
        release = () => resolve("members loaded");
        signal.addEventListener("abort", () => reject(new Error("Cancelled")));
      }),
  );
  const observer = new QueryObserver(client, {
    queryKey: ["projects", "OLD", "members"],
    queryFn: request,
  });
  const unsubscribe = observer.subscribe(() => {});
  const response = client.fetchQuery({
    queryKey: ["projects", "OLD", "members"],
    queryFn: request,
  });
  const navigate = vi.fn();
  showCreatedTeam(client, team, teamCreateSession(client), navigate, () =>
    Promise.reject(new Error("Unavailable")),
  );
  expect(navigate).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
  expect(client.getQueryData(projectsQuery.queryKey)).toEqual([team]);
  release();
  await expect(response).resolves.toBe("members loaded");
  expect(request).toHaveBeenCalledOnce();
  unsubscribe();
});

test("a creation response after the session changes leaves the new session untouched", () => {
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  const session = teamCreateSession(client);
  client.clear();
  client.setQueryData(meQuery.queryKey, { id: "second" } as never);
  const navigate = vi.fn();
  const refresh = vi.fn();
  showCreatedTeam(client, team, session, navigate, refresh);
  expect(client.getQueryData(projectsQuery.queryKey)).toBeUndefined();
  expect(navigate).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});

test("a current list replaces the seed and an existing entry is never overwritten", async () => {
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  const existing = { ...team, name: "Existing" };
  client.setQueryData(projectsQuery.queryKey, [existing]);
  let resolve!: (teams: Project[]) => void;
  const refresh = new Promise<Project[]>((done) => {
    resolve = done;
  });
  const navigate = vi.fn();
  showCreatedTeam(
    client,
    team,
    teamCreateSession(client),
    navigate,
    () => refresh,
  );
  expect(navigate).toHaveBeenCalledOnce();
  expect(client.getQueryData(projectsQuery.queryKey)).toEqual([existing]);
  resolve([]);
  await vi.waitFor(() =>
    expect(client.getQueryData(projectsQuery.queryKey)).toEqual([]),
  );
});

test("a refresh that arrives after a session change cannot replace the new list", async () => {
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  let resolve!: (teams: Project[]) => void;
  const refresh = new Promise<Project[]>((done) => {
    resolve = done;
  });
  showCreatedTeam(
    client,
    team,
    teamCreateSession(client),
    () => {},
    () => refresh,
  );
  client.clear();
  client.setQueryData(meQuery.queryKey, { id: "first" } as never);
  client.setQueryData(projectsQuery.queryKey, []);
  resolve([team]);
  await refresh;
  expect(client.getQueryData(projectsQuery.queryKey)).toEqual([]);
});
