import type { Outcome, ProjectId, ProjectKey, User } from "@resolay/schema";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import {
  captureSession,
  invalidateOutcomeProgress,
  meQuery,
  outcomeQuery,
  outcomesQuery,
  outcomeTasksQuery,
} from "./api.ts";
import { showSavedOutcome } from "./outcome-cache.ts";
import { sampleOutcome } from "./outcome-fixture.ts";

const person = { id: "person" } as User;
const other = { id: "other" } as User;
const project = { ...sampleOutcome("Shared"), version: 2 };
const earlier = { ...project, version: 1 };
const detail = outcomeQuery(person.id, project.id);
const lists = [
  outcomesQuery(person.id).queryKey,
  outcomesQuery(person.id, "ABC" as ProjectKey, "planned").queryKey,
  outcomesQuery(person.id, undefined, undefined, true).queryKey,
];
const team = "team" as ProjectId;
const tasks = [false, true].map(
  (archived) =>
    outcomeTasksQuery(person.id, project.id, [team], "priority", archived)
      .queryKey,
);

function signedIn() {
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, person);
  client.setQueryData(detail.queryKey, project);
  for (const queryKey of lists) client.setQueryData(queryKey, [project]);
  for (const queryKey of tasks) client.setQueryData(queryKey, []);
  return client;
}

afterEach(() => vi.unstubAllGlobals());

test("project lists, details and tasks belong to one viewer and task reads follow the visible teams", () => {
  const client = signedIn();
  expect(client.getQueryData(outcomesQuery(other.id).queryKey)).toBeUndefined();
  expect(
    client.getQueryData(outcomeQuery(other.id, project.id).queryKey),
  ).toBeUndefined();
  for (const archived of [false, true]) {
    expect(
      client.getQueryData(
        outcomeTasksQuery(other.id, project.id, [team], "priority", archived)
          .queryKey,
      ),
    ).toBeUndefined();
    expect(
      client.getQueryData(
        outcomeTasksQuery(person.id, project.id, [], "priority", archived)
          .queryKey,
      ),
    ).toBeUndefined();
  }
});

test("late edits, archives and removals cannot affect a new session", async () => {
  const client = signedIn();
  const session = captureSession(client);
  const leave = vi.fn();
  client.clear();
  client.setQueryData(meQuery.queryKey, other);
  for (const next of [
    project,
    { ...project, archivedAt: "2026-01-01T00:00:00Z" },
    undefined,
  ]) {
    await showSavedOutcome(client, session, project.id, next, leave);
  }
  expect(client.getQueriesData({ queryKey: ["outcomes"] })).toEqual([]);
  expect(leave).not.toHaveBeenCalled();
});

test("a new session for the same person discards a response during cancellation", async () => {
  const client = signedIn();
  const applying = showSavedOutcome(
    client,
    captureSession(client),
    project.id,
    project,
    vi.fn(),
  );
  client.clear();
  client.setQueryData(meQuery.queryKey, person);
  await applying;
  expect(client.getQueryData(detail.queryKey)).toBeUndefined();
});

test("a removal cannot turn a refused list back into visible cached rows", async () => {
  const client = signedIn();
  const queryKey = outcomesQuery(person.id, "HIDDEN" as ProjectKey).queryKey;
  client.setQueryData(queryKey, [project, sampleOutcome("Hidden")]);
  await expect(
    client.fetchQuery({
      queryKey,
      queryFn: async () => {
        throw new Error("Not found");
      },
    }),
  ).rejects.toThrow("Not found");
  await showSavedOutcome(
    client,
    captureSession(client),
    project.id,
    undefined,
    vi.fn(),
  );
  expect(client.getQueryData(queryKey)).toBeUndefined();
});

test("a removal cancels reads and clears every list, detail and task variant before leaving", async () => {
  const client = signedIn();
  const remaining = { ...project, id: "remaining" } as Outcome;
  for (const queryKey of lists)
    client.setQueryData(queryKey, [remaining, project]);
  const signals: AbortSignal[] = [];
  const reads = [...lists, detail.queryKey, ...tasks].map((queryKey) =>
    client
      .fetchQuery({
        queryKey,
        queryFn: ({ signal }) => {
          signals.push(signal);
          return new Promise<never>(() => {});
        },
      })
      .catch(() => "canceled"),
  );
  const leave = vi.fn(() => {
    for (const key of lists) {
      expect(client.getQueryData(key)).toEqual([remaining]);
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    }
    for (const key of [detail.queryKey, ...tasks])
      expect(client.getQueryState(key)).toBeUndefined();
  });
  await showSavedOutcome(
    client,
    captureSession(client),
    project.id,
    undefined,
    leave,
  );
  expect(leave).toHaveBeenCalledOnce();
  await Promise.all(reads);
  expect(signals).toHaveLength(reads.length);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
});

test("an older detail read finishing after a save and a lower version arriving later cannot undo it", async () => {
  const client = signedIn();
  client.setQueryData(detail.queryKey, earlier);
  vi.stubGlobal("location", new URL("https://example.test/"));
  const pending = Promise.withResolvers<Response>();
  const fetch = vi
    .fn<(request: Request) => Promise<Response>>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json(earlier));
  vi.stubGlobal("fetch", fetch);
  const read = client.fetchQuery(detail).catch(() => "canceled");
  const session = captureSession(client);
  await showSavedOutcome(client, session, project.id, project, vi.fn());
  expect(fetch.mock.calls[0]?.[0].signal.aborted).toBe(true);
  pending.resolve(Response.json(earlier));
  await read;
  expect(client.getQueryData(detail.queryKey)).toEqual(project);
  expect(await client.fetchQuery(detail)).toEqual(project);
  await showSavedOutcome(client, session, project.id, earlier, vi.fn());
  expect(client.getQueryData(detail.queryKey)).toEqual(project);
});

test("a linked task write invalidates project detail and every list for the current viewer", () => {
  const client = signedIn();
  invalidateOutcomeProgress(client, captureSession(client), project.id);
  for (const key of [detail.queryKey, ...lists])
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
});
