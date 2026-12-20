import type { Page } from "@playwright/test";
import { Email, loginRoute, problemStatus, problemType } from "@resolay/schema";
import { type Client, ProblemError } from "@resolay/sdk";
import { expect, test, vi } from "vitest";
import type { Account } from "./authentik-checklist-config.ts";
import {
  SecretEntryError,
  secretTyped,
  signInWithResolayApi,
  signInWithResolayPassword,
} from "./authentik-checklist-login.ts";
import { redactedBrief, redactorOf } from "./authentik-checklist-report.ts";
import { TotpCodes, totpCode } from "./authentik-checklist-totp.ts";

vi.mock("@playwright/test", () => ({
  expect: () => ({ toBeVisible: async () => {} }),
}));

const secret = "two  spaces\nand a line break";

test("a failed secret entry throws a fixed diagnostic that keeps neither the original message, its call log, nor its cause", async () => {
  const original = new Error(
    `locator.fill: Timeout 5000ms exceeded.\nCall log:\n  - fill("${secret}")`,
    { cause: new Error(secret) },
  );
  const thrown = await secretTyped(
    () => Promise.reject(original),
    "Could not type the password.",
  ).catch((error: unknown) => error);
  expect(thrown).toBeInstanceOf(SecretEntryError);
  expect(thrown).toMatchObject({ message: "Could not type the password." });
  expect((thrown as Error).cause).toBeUndefined();
  expect(String((thrown as Error).stack)).not.toContain("two  spaces");
});

test("a secret with consecutive spaces and a line break is redacted before the message is normalized or cut", () => {
  const redact = redactorOf([secret]);
  const echoed = new Error(
    `${"x".repeat(390)} the server echoed ${secret} back`,
  );
  const brief = redactedBrief(echoed, redact);
  expect(brief).not.toContain("two");
  expect(brief).not.toContain("line break");
  expect(redactedBrief(new Error(`refused: ${secret}.`), redact)).toBe(
    "refused: [redacted].",
  );
});

const totpSecret = Buffer.from("12345678901234567890");
const breakGlass: Account = {
  email: Email.parse("admin@example.test"),
  password: "example password",
  authentik: {
    label: "break-glass admin",
    variablePrefix: "AUTHENTIK_CHECKLIST_BREAK_GLASS_",
    login: "admin@example.test",
    password: "example Authentik password",
  },
  totp: {
    variable: "AUTHENTIK_CHECKLIST_BREAK_GLASS_TOTP_SECRET",
    secret: totpSecret,
  },
};
const origin = "https://resolay.example.test";
const stopped =
  "Two-factor sign-in for break-glass admin stopped for this run after Resolay refused an authentication code.";

function signInClock() {
  let now = 69_000;
  const wait = vi.fn(async (ms: number) => {
    now += ms;
  });
  return { codes: new TotpCodes(() => now, wait), wait };
}

function refusal(slug: "totp-required" | "invalid-credentials") {
  return {
    type: problemType(slug),
    title: slug,
    status: problemStatus(slug),
  };
}

test.each(["totp-required", "invalid-credentials"] as const)(
  "an API code refusal (%s) stops later API and browser sign-in for that account",
  async (slug) => {
    const { codes, wait } = signInClock();
    const request = vi
      .fn<Client["request"]>()
      .mockRejectedValueOnce(new ProblemError(refusal("totp-required")))
      .mockRejectedValueOnce(new ProblemError(refusal(slug)));
    const api = { request };
    await expect(
      signInWithResolayApi(api, breakGlass, { codes }),
    ).rejects.toThrow("AUTHENTIK_CHECKLIST_BREAK_GLASS_TOTP_SECRET");
    const { email, password } = breakGlass;
    expect(request.mock.calls).toEqual([
      [loginRoute, { body: { email, password } }],
      [
        loginRoute,
        { body: { email, password, code: totpCode(totpSecret, 2) } },
      ],
    ]);
    await expect(
      signInWithResolayApi(api, breakGlass, { codes }),
    ).rejects.toThrow(stopped);
    const pageUrl = vi.fn(() => origin);
    await expect(
      signInWithResolayPassword(
        { url: pageUrl } as unknown as Page,
        breakGlass,
        origin,
        { codes },
      ),
    ).rejects.toThrow(stopped);
    expect(pageUrl).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(() =>
      codes.assertSignInAllowed("member@example.test"),
    ).not.toThrow();
  },
);

test("a browser code refusal stops later browser and API sign-in before another submission", async () => {
  const { codes, wait } = signInClock();
  const response = {
    ok: () => false,
    status: () => 401,
    json: async () => refusal("totp-required"),
  };
  const url = vi.fn(() => origin);
  const fill = vi.fn(async () => {});
  const click = vi.fn(async () => {});
  const page = {
    url,
    getByLabel: () => ({ fill }),
    getByRole: () => ({ click }),
    waitForResponse: vi
      .fn()
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({
        ...response,
        json: async () => refusal("invalid-credentials"),
      }),
  } as unknown as Page;
  const signIn = () =>
    signInWithResolayPassword(page, breakGlass, origin, { codes });
  await expect(signIn()).rejects.toThrow(
    "Resolay refused the authentication code for break-glass admin (HTTP 401).",
  );
  const urlChecks = url.mock.calls.length;
  await expect(signIn()).rejects.toThrow(stopped);
  const request = vi.fn<Client["request"]>();
  await expect(
    signInWithResolayApi({ request }, breakGlass, { codes }),
  ).rejects.toThrow(stopped);
  expect(url).toHaveBeenCalledTimes(urlChecks);
  expect(click).toHaveBeenCalledTimes(2);
  expect(fill).toHaveBeenCalledTimes(3);
  expect(request).not.toHaveBeenCalled();
  expect(wait).toHaveBeenCalledTimes(1);
});
