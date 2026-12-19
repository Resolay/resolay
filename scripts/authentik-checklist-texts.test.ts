import { problemCatalog, ssoDenyDetail } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  breakGlassOutputOf,
  expectedText,
  instanceVersionOf,
  restartCountOf,
} from "./authentik-checklist-texts.ts";

const resolayUrl = new URL("https://resolay.example.test");

test("the product's refusal texts and its answer to a refused password are the ones the checklist expects", () => {
  expect(ssoDenyDetail).toMatchObject(expectedText.denied);
  expect(problemCatalog["invalid-credentials"]).toEqual(
    expectedText.refusedPassword,
  );
});

describe("breakGlassOutputOf", () => {
  test("finds the link after the line the server CLI prints", () => {
    const output =
      "Sign-in link for root@example.test, valid for 5 minutes and usable once:\nhttps://resolay.example.test/sign-in/link#token=AbC-123_x\n";
    expect(breakGlassOutputOf(output, "root@example.test", resolayUrl)).toEqual(
      {
        ok: true,
        link: "https://resolay.example.test/sign-in/link#token=AbC-123_x",
        token: "AbC-123_x",
      },
    );
  });

  test("says which line is missing without repeating the output", () => {
    const output = "No user has the email root@example.test.\n";
    const parsed = breakGlassOutputOf(output, "root@example.test", resolayUrl);
    expect(parsed).toEqual({
      ok: false,
      problem:
        'The break-glass command printed no line "Sign-in link for root@example.test, valid for 5 minutes and usable once:"',
    });
  });

  test("refuses a link under another origin and does not repeat it", () => {
    const output =
      "Sign-in link for root@example.test, valid for 5 minutes and usable once:\nhttps://elsewhere.example.test/sign-in/link#token=secret-token\n";
    const parsed = breakGlassOutputOf(output, "root@example.test", resolayUrl);
    expect(parsed).toEqual({
      ok: false,
      problem:
        "The break-glass command printed no https://resolay.example.test/sign-in/link#token=… line",
    });
  });
});

describe("instanceVersionOf", () => {
  test.each([
    ["0.2.0\n", "0.2.0"],
    ["v1.4.0-rc.1\nmore\n", "v1.4.0-rc.1"],
    ["Resolay 0.2.0\n", "not recorded"],
    ["error: pod not found\n", "not recorded"],
    ["", "not recorded"],
  ])("reads %j as %j", (output, version) => {
    expect(instanceVersionOf(output)).toBe(version);
  });
});

describe("restartCountOf", () => {
  test.each([
    ["0\n", "0"],
    ["2 0\n", "2 0"],
    ["  3\t1 \n", "3 1"],
    ["", null],
    ["Error from server (NotFound)\n", null],
    ["-1\n", null],
  ])("reads %j as %j", (output, count) => {
    expect(restartCountOf(output)).toBe(count);
  });
});
