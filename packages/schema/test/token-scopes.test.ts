import { Scope, scopesHeldBy } from "@resolay/schema";
import { expect, test } from "vitest";

test("token scopes and the actors that can hold them stay compatible", () => {
  const memberScopes = ["read", "tasks:write", "comments:write"];
  const adminScopes = [...memberScopes, "webhooks:manage", "admin"];
  expect(Scope.options).toEqual(adminScopes);
  expect([...scopesHeldBy("admin")]).toEqual(adminScopes);
  expect([...scopesHeldBy("member")]).toEqual(memberScopes);
  expect([...scopesHeldBy("agent")]).toEqual(memberScopes);
});
