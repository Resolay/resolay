import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "vitest";
import { dropHeldGrant } from "./screens/security-and-access.tsx";

test("a revoked connection leaves the lists that hold it, and the list of another agent keeps its error and timestamp", async () => {
  const client = new QueryClient();
  const own = ["me", "oauth-grants"];
  const agent = ["agents", "first", "oauth-grants"];
  const other = ["agents", "second", "oauth-grants"];
  client.setQueryData(own, [{ id: "revoked" }, { id: "kept" }]);
  client.setQueryData(agent, [{ id: "revoked" }]);
  client.setQueryData(other, [{ id: "another" }], { updatedAt: 1 });
  await expect(
    client.fetchQuery({
      queryKey: other,
      queryFn: () => Promise.reject(new Error("Unavailable")),
      retry: false,
    }),
  ).rejects.toThrow("Unavailable");
  const held = client.getQueryState(other);
  dropHeldGrant(client, "revoked");
  expect(client.getQueryData(own)).toEqual([{ id: "kept" }]);
  expect(client.getQueryData(agent)).toEqual([]);
  expect(client.getQueryState(other)).toBe(held);
  client.clear();
});
