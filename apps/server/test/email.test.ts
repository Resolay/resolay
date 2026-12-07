import { describe, expect, test } from "vitest";
import { parseConfig } from "../src/config.ts";

const smtpPassword = "hunter2-smtp-password";

const requiredEnvironment = {
  DATABASE_URL: "postgres://resolay@localhost:5432/resolay",
  RESOLAY_PUBLIC_URL: "https://resolay.example.test",
  RESOLAY_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
};

function configError(environment: Record<string, string>): string {
  try {
    parseConfig({ ...requiredEnvironment, ...environment });
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("parseConfig accepted the environment");
}

describe("email configuration", () => {
  test("email is off when both variables are unset or empty", () => {
    expect(parseConfig(requiredEnvironment).email).toBeNull();
    expect(
      parseConfig({
        ...requiredEnvironment,
        RESOLAY_SMTP_URL: "",
        RESOLAY_EMAIL_FROM: "",
      }).email,
    ).toBeNull();
  });

  test("both variables set configure the SMTP URL and the sender", () => {
    const { email } = parseConfig({
      ...requiredEnvironment,
      RESOLAY_SMTP_URL: `smtps://mailer:${smtpPassword}@smtp.example.test:465`,
      RESOLAY_EMAIL_FROM: "Resolay <resolay@example.test>",
    });
    expect(email?.smtpUrl.href).toBe(
      `smtps://mailer:${smtpPassword}@smtp.example.test:465`,
    );
    expect(email?.from).toBe("Resolay <resolay@example.test>");
  });

  test("the server refuses RESOLAY_SMTP_URL without RESOLAY_EMAIL_FROM, naming the missing one, and never echoes the password", () => {
    const message = configError({
      RESOLAY_SMTP_URL: `smtps://mailer:${smtpPassword}@smtp.example.test:465`,
    });
    expect(message).toMatch(/^Invalid configuration: RESOLAY_EMAIL_FROM /);
    expect(message).not.toContain(smtpPassword);
  });

  test("the server refuses RESOLAY_EMAIL_FROM without RESOLAY_SMTP_URL, naming the missing one", () => {
    expect(
      configError({ RESOLAY_EMAIL_FROM: "Resolay <resolay@example.test>" }),
    ).toMatch(/^Invalid configuration: RESOLAY_SMTP_URL /);
  });

  test("an SMTP URL that is not smtp or smtps is refused without echoing the password", () => {
    const message = configError({
      RESOLAY_SMTP_URL: `https://mailer:${smtpPassword}@smtp.example.test`,
      RESOLAY_EMAIL_FROM: "Resolay <resolay@example.test>",
    });
    expect(message).toMatch(/^Invalid configuration:/);
    expect(message).toContain("RESOLAY_SMTP_URL");
    expect(message).not.toContain(smtpPassword);
  });
});
