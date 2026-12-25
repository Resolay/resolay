import { expect, test } from "vitest";
import { GitHubConnection } from "../src/github.ts";

test("a connection from a server that does not name the last delivery has none", () => {
  const connection = {
    appId: 4711,
    slug: "resolay-acme",
    account: "acme",
    installed: true,
    listedAt: null,
    repositories: [],
  };

  expect(GitHubConnection.parse(connection)).toEqual({
    ...connection,
    lastDeliveryAt: null,
  });
});
