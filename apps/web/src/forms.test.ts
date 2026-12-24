import { ProblemError } from "@resolay/sdk";
import { expect, test, vi } from "vitest";
import {
  errorAt,
  fieldErrors,
  localPath,
  returnAfterSignIn,
  tokenInHash,
} from "./forms.ts";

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

test("a field shows the error at its pointer or at a pointer inside it, such as one entry of its list", () => {
  const errors = new Map([
    ["/jit/allowedDomains/2", "Use a domain such as example.com."],
    ["/scopes", "Include the openid scope."],
  ]);
  expect(errorAt(errors, "/jit/allowedDomains")).toBe(
    "Use a domain such as example.com.",
  );
  expect(errorAt(errors, "/scopes")).toBe("Include the openid scope.");
  expect(errorAt(errors, "/scope")).toBeUndefined();
  expect(errorAt(errors, "/slug")).toBeUndefined();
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

vi.stubGlobal("location", new URL("https://app.example.test/sign-in"));

test("a return path keeps its path, query and fragment", () => {
  expect(localPath("/tasks/ENG-1?tab=relay#comment-2")).toBe(
    "/tasks/ENG-1?tab=relay#comment-2",
  );
  expect(localPath("https://app.example.test/tasks/ENG-1")).toBe(
    "/tasks/ENG-1",
  );
  expect(localPath("/tasks\\ENG-1")).toBe("/tasks/ENG-1");
  expect(localPath(undefined)).toBeNull();
});

test.each([
  ["a tab", "/\t/other.example.test/x"],
  ["a line feed", "/\n/other.example.test/x"],
  ["a carriage return", "/\r/other.example.test/x"],
  ["backslashes", "\\\\other.example.test/x"],
  ["two slashes", "//other.example.test/x"],
  ["a slash and a backslash", "/\\other.example.test/x"],
  ["an absolute URL", "https://other.example.test/x"],
  ["a dot segment before two slashes", "/.//other.example.test/x"],
  ["another scheme", "javascript:void(0)"],
  ["an unfinished address", "http://["],
])("a return path always stays on this site: %s", (_, target) => {
  expect(localPath(target)).toBeNull();
  expect(returnAfterSignIn(target).href).toBe("/");
});

test("after sign-in, a path the server serves under /oauth/ loads as a page, any other path on this site opens in the app, and anything else opens the start page", () => {
  const authorize =
    "/oauth/authorize?response_type=code&client_id=3f9c1a7e5b2d4c6e8a0b1c2d3e4f5a6b";
  expect(returnAfterSignIn(authorize)).toEqual({
    href: authorize,
    reloadDocument: true,
  });
  expect(returnAfterSignIn("/tasks/ENG-1")).toEqual({
    href: "/tasks/ENG-1",
    reloadDocument: false,
  });
  expect(returnAfterSignIn("/oauthless")).toEqual({
    href: "/oauthless",
    reloadDocument: false,
  });
  expect(returnAfterSignIn("//other.example.test/oauth/authorize")).toEqual({
    href: "/",
    reloadDocument: false,
  });
  expect(returnAfterSignIn(undefined)).toEqual({
    href: "/",
    reloadDocument: false,
  });
});

test("returning to the filtered audit log retains its search parameters", () => {
  const href = "/settings/admin/audit-log?type=userUpdate&hideSignIns=true";
  expect(returnAfterSignIn(href)).toEqual({ href, reloadDocument: false });
});
