import type { ProjectKey, User } from "@resolay/schema";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { captureSession, meQuery, outcomeQuery, outcomesQuery } from "./api.ts";
import { showCreatedOutcome } from "./outcome-create-cache.ts";
import { sampleOutcome } from "./outcome-fixture.ts";

const person = { id: "person" } as User;
const first = sampleOutcome("First");
const second = sampleOutcome("Second");
const listKey = outcomesQuery(person.id).queryKey;

afterEach(() => vi.unstubAllGlobals());

test("each creation refreshes the list and the later answer wins in reverse order", async () => {
  vi.stubGlobal("location", new URL("https://example.test/"));
  const old = Promise.withResolvers<Response>();
  const fresh = Promise.withResolvers<Response>();
  const fetch = vi
    .fn<(request: Request) => Promise<Response>>()
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(fresh.promise);
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, person);
  const session = captureSession(client);
  const filtered = outcomesQuery(
    person.id,
    "ABC" as ProjectKey,
    "planned",
  ).queryKey;
  client.setQueryData(filtered, []);
  client.setQueryData(meQuery.queryKey, { ...person, displayName: "New name" });
  const open = vi.fn();
  await showCreatedOutcome(client, first, session, open);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(client.getQueryState(filtered)?.isInvalidated).toBe(true);
  await showCreatedOutcome(client, second, session, open);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(listKey)).toEqual([second, first]);
  expect(
    client.getQueryData(outcomeQuery(person.id, second.id).queryKey),
  ).toEqual(second);
  expect(fetch.mock.calls[0]?.[0].signal.aborted).toBe(true);
  const updated = [{ ...second, name: "Updated on the server" }, first];
  fresh.resolve(Response.json({ data: updated, nextCursor: null }));
  await vi.waitFor(() => expect(client.getQueryData(listKey)).toEqual(updated));
  old.resolve(Response.json({ data: [first], nextCursor: null }));
  await old.promise;
  expect(client.getQueryData(listKey)).toEqual(updated);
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
