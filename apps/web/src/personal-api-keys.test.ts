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
  test("full access asks for every scope a member holds and no admin scope", () => {
    expect(createKeyBody(filled, "member")).toEqual({
      name: "Deploy script",
      scopes: ["read", "tasks:write", "comments:write", "webhooks:manage"],
      expiresInDays: 90,
    });
  });

  test("full access asks for every scope an admin holds, webhooks:manage and admin included", () => {
    expect(createKeyBody(filled, "admin").scopes).toEqual([
      "read",
      "tasks:write",
      "comments:write",
      "webhooks:manage",
      "admin",
    ]);
  });

  test("full access ignores permissions left checked from only selected permissions", () => {
    expect(
      createKeyBody({ ...filled, checkedScopes: ["read"] }, "member").scopes,
    ).toEqual(["read", "tasks:write", "comments:write", "webhooks:manage"]);
  });

  test("only selected permissions asks for exactly the checked scopes", () => {
    expect(
      createKeyBody(
        {
          ...filled,
          access: "restricted",
          checkedScopes: ["read", "comments:write"],
        },
        "admin",
      ).scopes,
    ).toEqual(["read", "comments:write"]);
  });

  test("only selected permissions with nothing checked asks for no scope, which the server refuses", () => {
    expect(
      createKeyBody({ ...filled, access: "restricted" }, "admin").scopes,
    ).toEqual([]);
  });
});

describe("expiration", () => {
  test("a new key expires in 90 days unless the person picks otherwise", () => {
    expect(defaultExpiry.label).toBe("90 days");
    expect(createKeyBody(filled, "member").expiresInDays).toBe(90);
  });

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
