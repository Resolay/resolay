import { expect, test } from "vitest";
import { SecretEntryError, secretTyped } from "./authentik-checklist-login.ts";
import { redactedBrief, redactorOf } from "./authentik-checklist-report.ts";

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
