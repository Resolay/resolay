import type { Outcome, User } from "@resolay/schema";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, test, vi } from "vitest";
import { showCreatedOutcome } from "./outcome-create-cache.ts";

const requests = vi.hoisted(() => ({
  pending: [] as Array<{
    signal: AbortSignal;
    resolve: (outcomes: Outcome[]) => void;
  }>,
}));
vi.mock("./api.ts", () => ({
  meQuery: { queryKey: ["me"] },
  outcomeQuery: (id: string) => ({ queryKey: ["outcomes", "detail", id] }),
  outcomesQuery: () => ({
    queryKey: ["outcomes", { archived: false }],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      new Promise<Outcome[]>((resolve) =>
        requests.pending.push({ signal, resolve }),
      ),
  }),
}));
const session = { id: "person" } as User;
const first = { id: "first" } as Outcome;
const second = { id: "second" } as Outcome;
const listKey = ["outcomes", { archived: false }];

describe("created project cache", () => {
  test("later creates cancel older refreshes even when their responses arrive in reverse order", async () => {
    requests.pending.length = 0;
    const client = new QueryClient();
    client.setQueryData(["me"], session);
    const open = vi.fn();
    await showCreatedOutcome(client, first, session, open);
    await showCreatedOutcome(client, second, session, open);
    expect(open).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(listKey)).toEqual([second, first]);
    const [old, fresh] = requests.pending;
    expect(old?.signal.aborted).toBe(true);
    fresh?.resolve([second, first]);
    await vi.waitFor(() =>
      expect(client.getQueryState(listKey)?.fetchStatus).toBe("idle"),
    );
    old?.resolve([first]);
    await Promise.resolve();
    expect(client.getQueryData(listKey)).toEqual([second, first]);
  });
  test("does not seed or open after the session changes", async () => {
    const client = new QueryClient();
    client.setQueryData(["me"], { id: "another person" });
    const open = vi.fn();
    await showCreatedOutcome(client, first, session, open);
    expect(client.getQueryData(listKey)).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });
});
