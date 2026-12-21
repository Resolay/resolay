import type { ProjectKey, User } from "@resolay/schema";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { captureSession, meQuery, outcomeQuery, outcomesQuery } from "./api.ts";
import { showCreatedOutcome } from "./outcome-create-cache.ts";
import { sampleOutcome } from "./outcome-fixture.ts";

const person = { id: "person" } as User;
const first = sampleOutcome("First");
const second = sampleOutcome("Second");
const firstOnServer = { ...first, description: "Written on the server" };
const listKey = outcomesQuery(person.id).queryKey;

afterEach(() => vi.unstubAllGlobals());

test("creation refreshes observed filtered lists and detail, and the later unfiltered answer wins", async () => {
  vi.stubGlobal("location", new URL("https://example.test/"));
  const old = Promise.withResolvers<Response>();
  const fresh = Promise.withResolvers<Response>();
  const fetchList = vi
    .fn<(request: Request) => Promise<Response>>()
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(fresh.promise);
  const filteredReply = vi
    .fn<() => Promise<Response>>()
    .mockImplementationOnce(async () =>
      Response.json({ data: [first], nextCursor: null }),
    )
    .mockImplementationOnce(async () =>
      Response.json({ data: [second, first], nextCursor: null }),
    );
  const fetch = vi.fn((request: Request) => {
    const url = new URL(request.url);
    if (url.searchParams.has("team")) return filteredReply();
    if (url.pathname.endsWith(first.id))
      return Promise.resolve(Response.json(firstOnServer));
    if (url.pathname.endsWith(second.id))
      return Promise.resolve(Response.json(second));
    return fetchList(request);
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, person);
  const session = captureSession(client);
  const filtered = outcomesQuery(person.id, "ABC" as ProjectKey, "planned");
  client.setQueryData(filtered.queryKey, []);
  const observed = new QueryObserver(client, {
    ...filtered,
    refetchOnMount: false,
  });
  const unsubscribe = observed.subscribe(() => {});
  client.setQueryData(meQuery.queryKey, { ...person, displayName: "New name" });
  const open = vi.fn();
  await showCreatedOutcome(client, first, session, open);
  expect(fetchList).toHaveBeenCalledTimes(1);
  await vi.waitFor(() =>
    expect(
      client.getQueryData(outcomeQuery(person.id, first.id).queryKey),
    ).toEqual(firstOnServer),
  );
  await vi.waitFor(() =>
    expect(observed.getCurrentResult().data).toEqual([first]),
  );
  await showCreatedOutcome(client, second, session, open);
  expect(fetchList).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(listKey)).toEqual([second, first]);
  expect(
    client.getQueryData(outcomeQuery(person.id, second.id).queryKey),
  ).toEqual(second);
  expect(fetchList.mock.calls[0]?.[0].signal.aborted).toBe(true);
  await vi.waitFor(() =>
    expect(observed.getCurrentResult().data).toEqual([second, first]),
  );
  const updated = [{ ...second, name: "Updated on the server" }, first];
  fresh.resolve(Response.json({ data: updated, nextCursor: null }));
  await vi.waitFor(() => expect(client.getQueryData(listKey)).toEqual(updated));
  old.resolve(Response.json({ data: [first], nextCursor: null }));
  await old.promise;
  expect(client.getQueryData(listKey)).toEqual(updated);
  unsubscribe();
});

test("a creation from an earlier session cannot seed or open a project", async () => {
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, person);
  const session = captureSession(client);
  client.setQueryData(meQuery.queryKey, { id: "another person" } as User);
  const open = vi.fn();
  await showCreatedOutcome(client, first, session, open);
  expect(client.getQueryData(listKey)).toBeUndefined();
  expect(open).not.toHaveBeenCalled();
});
