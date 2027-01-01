import { describe, expect, test } from "vitest";
import {
  createKeyBody,
  defaultExpiry,
  expiryChoices,
  type PersonalApiKeyForm,
} from "./personal-api-keys.ts";

const filled: PersonalApiKeyForm = {
  name: "Deploy script",
  access: "full",
  checkedScopes: [],
  expiry: defaultExpiry,
};

describe("createKeyBody", () => {
  const member = ["read", "tasks:write", "comments:write", "webhooks:manage"];
  const restricted = { access: "restricted" } as const;

  test.each([
    {
      name: "full access asks for every scope a member holds and no admin scope",
      form: {},
      role: "member",
      scopes: member,
    },
    {
      name: "full access asks for every scope an admin holds, webhooks:manage and admin included",
      form: {},
      role: "admin",
      scopes: [...member, "admin"],
    },
    {
      name: "full access ignores permissions left checked from only selected permissions",
      form: { checkedScopes: ["read"] },
      role: "member",
      scopes: member,
    },
    {
      name: "only selected permissions asks for exactly the checked scopes",
      form: { ...restricted, checkedScopes: ["read", "comments:write"] },
      role: "admin",
      scopes: ["read", "comments:write"],
    },
    {
      name: "only selected permissions with nothing checked asks for no scope, which the server refuses",
      form: restricted,
      role: "admin",
      scopes: [],
    },
  ] as const)("$name", ({ form, role, scopes }) => {
    expect(createKeyBody({ ...filled, ...form }, role)).toEqual({
      name: "Deploy script",
      scopes,
      expiresInDays: 90,
    });
  });
});

describe("expiration", () => {
  test("the choices are 7 days, 30 days, 90 days and 1 year, then no expiration, which asks for a key that never expires", () => {
    expect(
      expiryChoices.map((expiry) => [
        expiry.label,
        createKeyBody({ ...filled, expiry }, "member").expiresInDays,
      ]),
    ).toEqual([
      ["7 days", 7],
      ["30 days", 30],
      ["90 days", 90],
      ["1 year", 365],
      ["No expiration", null],
    ]);
  });
});
