import { ProblemError } from "@resolay/sdk";
import { expect, test } from "vitest";
import { fieldErrors, localPath, tokenInHash } from "./forms.ts";

test("a validation problem becomes field errors keyed by the body pointer", () => {
  const error = new ProblemError({
    type: "urn:resolay:problem:validation",
    title: "Request validation failed",
    status: 400,
    errors: [
      { in: "body", pointer: "/admin/password", detail: "Too short" },
      { in: "query", pointer: "/limit", detail: "Too big" },
    ],
  });
  expect(fieldErrors(error)).toEqual(
    new Map([["/admin/password", "Too short"]]),
  );
});

test("other failures have no field errors", () => {
  const error = new ProblemError({
    type: "urn:resolay:problem:invalid-credentials",
    title: "Invalid email or password",
    status: 401,
  });
  expect(fieldErrors(error)).toEqual(new Map());
  expect(fieldErrors(null)).toEqual(new Map());
});

test("the token comes from the hash of a setup or invite link", () => {
  expect(tokenInHash("token=abc123")).toBe("abc123");
  expect(tokenInHash("#token=abc123")).toBe("abc123");
  expect(tokenInHash("")).toBeNull();
  expect(tokenInHash("token=")).toBeNull();
});

test("only paths on this site are followed after sign-in", () => {
  expect(localPath("/tasks/ENG-1?tab=relay")).toBe("/tasks/ENG-1?tab=relay");
  expect(localPath("//evil.example.test")).toBeNull();
  expect(localPath("/\\evil.example.test")).toBeNull();
  expect(localPath("https://evil.example.test")).toBeNull();
  expect(localPath(undefined)).toBeNull();
});
