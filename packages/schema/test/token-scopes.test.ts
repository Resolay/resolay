import { Scope, scopesHeldBy } from "@resolay/schema";
import { expect, test } from "vitest";

test("token scopes and the actors that can hold them stay compatible", () => {
  const agentScopes = ["read", "tasks:write", "comments:write"];
  const memberScopes = [...agentScopes, "webhooks:manage"];
  const adminScopes = [...memberScopes, "admin"];
  expect(Scope.options).toEqual(adminScopes);
  expect([...scopesHeldBy("admin")]).toEqual(adminScopes);
  expect([...scopesHeldBy("member")]).toEqual(memberScopes);
  expect([...scopesHeldBy("agent")]).toEqual(agentScopes);
});
