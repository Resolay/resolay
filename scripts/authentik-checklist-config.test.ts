import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  ChecklistConfigError,
  checklistProviders,
  envPrefix,
  envSpec,
  parseChecklistConfig,
  parseResolayUrl,
  redirectUriOf,
  secretInputsOf,
} from "./authentik-checklist-config.ts";

const complete = {
  RESOLAY_URL: "https://resolay.example.test",
  AUTHENTIK_URL: "https://auth.example.test/",
  APPLICATION_SLUG: "resolay",
  CLIENT_ID: "client-id",
  CLIENT_SECRET: "client-secret-value",
  EMAIL_TRUST: "claim",
  JIT_DOMAIN: "example.test",
  BREAK_GLASS_EMAIL: "Root@example.test",
  BREAK_GLASS_PASSWORD: "break-glass-password",
  BREAK_GLASS_AUTHENTIK_PASSWORD: "break-glass-authentik",
  SECOND_ADMIN_EMAIL: "second@example.test",
  SECOND_ADMIN_PASSWORD: "second-admin-password",
  SECOND_ADMIN_AUTHENTIK_PASSWORD: "second-admin-authentik",
  SECOND_ADMIN_AUTHENTIK_LOGIN: "second",
  MEMBER_EMAIL: "member@example.test",
  MEMBER_PASSWORD: "member-password-value",
  MEMBER_AUTHENTIK_PASSWORD: "member-authentik",
  NEW_PERSON_1_EMAIL: "new-1@example.test",
  NEW_PERSON_1_AUTHENTIK_PASSWORD: "new-1-authentik",
  NEW_PERSON_2_EMAIL: "new-2@example.test",
  NEW_PERSON_2_AUTHENTIK_PASSWORD: "new-2-authentik",
  BREAK_GLASS_COMMAND: JSON.stringify([
    "kubectl",
    "exec",
    "deploy/resolay",
    "--",
    "resolay-server",
    "admin",
    "break-glass",
  ]),
};

const totpSecrets = {
  BREAK_GLASS_TOTP_SECRET: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
  SECOND_ADMIN_TOTP_SECRET: "IJBEGRCFIZDUQSKKJNGE2TSPKBIVEU2U",
  MEMBER_TOTP_SECRET: "IFBEGRCFIZDUQSKKJNGE2TSPKBIVEU2U",
};

function envOf(values: Record<string, string>): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      `${envPrefix}${name}`,
      value,
    ]),
  );
}

function problemsOf(values: Record<string, string>): readonly string[] {
  try {
    parseChecklistConfig(envOf(values), "/work");
  } catch (error) {
    if (error instanceof ChecklistConfigError) return error.problems;
    throw error;
  }
  return [];
}

describe("parseChecklistConfig", () => {
  test("names every missing required variable in one error and repeats no value", () => {
    const { CLIENT_ID, MEMBER_PASSWORD, NEW_PERSON_2_EMAIL, ...rest } =
      complete;
    const problems = problemsOf(rest);
    expect(problems).toEqual([
      "Set AUTHENTIK_CHECKLIST_CLIENT_ID, AUTHENTIK_CHECKLIST_MEMBER_PASSWORD, AUTHENTIK_CHECKLIST_NEW_PERSON_2_EMAIL.",
    ]);
    for (const value of Object.values(rest)) {
      expect(problems.join("\n")).not.toContain(value);
    }
  });

  const required = envSpec
    .filter((row) => row.required)
    .map((row) => `${envPrefix}${row.name}`);
  const notACommand =
    'AUTHENTIK_CHECKLIST_VERSION_COMMAND must be a JSON array of strings, such as ["kubectl","exec","-n","<namespace>","deploy/resolay","--","resolay-server","admin","break-glass"].';
  const notAWait =
    "AUTHENTIK_CHECKLIST_WAIT_SECONDS must be an integer, 1 to 999.";

  test.each<[string, Record<string, string>, string]>([
    [
      "the five emails must name five different people, whatever their case",
      { ...complete, NEW_PERSON_2_EMAIL: "NEW-1@example.test" },
      "The five AUTHENTIK_CHECKLIST_*_EMAIL variables must name five different people.",
    ],
    [
      "with nothing set, lists every required variable of the table",
      {},
      `Set ${required.join(", ")}.`,
    ],
    [
      "refuses a service token ID without the secret and names the secret",
      { ...complete, CF_ACCESS_CLIENT_ID: "access-id" },
      "Set AUTHENTIK_CHECKLIST_CF_ACCESS_CLIENT_SECRET too, or unset AUTHENTIK_CHECKLIST_CF_ACCESS_CLIENT_ID.",
    ],
    [
      "refuses a service token secret without the ID and names the ID",
      { ...complete, CF_ACCESS_CLIENT_SECRET: "access-secret" },
      "Set AUTHENTIK_CHECKLIST_CF_ACCESS_CLIENT_ID too, or unset AUTHENTIK_CHECKLIST_CF_ACCESS_CLIENT_SECRET.",
    ],
    [
      "refuses a new person outside the JIT domain",
      { ...complete, NEW_PERSON_2_EMAIL: "new-2@other.example" },
      "AUTHENTIK_CHECKLIST_NEW_PERSON_2_EMAIL must be in AUTHENTIK_CHECKLIST_JIT_DOMAIN, example.test, so that just-in-time provisioning admits the person.",
    ],
    [
      "accepts only claim and always as email trust",
      { ...complete, EMAIL_TRUST: "never" },
      "AUTHENTIK_CHECKLIST_EMAIL_TRUST must be claim or always.",
    ],
    [
      "refuses a command that is not JSON",
      { ...complete, VERSION_COMMAND: "kubectl exec" },
      notACommand,
    ],
    [
      "refuses a command that is an empty array",
      { ...complete, VERSION_COMMAND: "[]" },
      notACommand,
    ],
    [
      "refuses a command that is an array with a number",
      { ...complete, VERSION_COMMAND: '["kubectl", 1]' },
      notACommand,
    ],
    [
      "refuses a command that is an object",
      { ...complete, VERSION_COMMAND: '{"command":"kubectl"}' },
      notACommand,
    ],
    [
      'refuses to wait "0" seconds',
      { ...complete, WAIT_SECONDS: "0" },
      notAWait,
    ],
    [
      'refuses to wait "5s" seconds',
      { ...complete, WAIT_SECONDS: "5s" },
      notAWait,
    ],
    [
      'refuses to wait "1000" seconds',
      { ...complete, WAIT_SECONDS: "1000" },
      notAWait,
    ],
    [
      "refuses a Resolay URL with a path",
      { ...complete, RESOLAY_URL: "https://example.test/resolay" },
      "AUTHENTIK_CHECKLIST_RESOLAY_URL must be an origin such as https://resolay.example.test, with no path, query or credentials.",
    ],
  ])("%s", (_title, values, problem) => {
    expect(problemsOf(values)).toEqual([problem]);
  });

  test.each(["DEBUG", "PWDEBUG", "NODE_DEBUG"])(
    "refuses to start while %s is set, because debug output prints secrets, and does not repeat its value",
    (name) => {
      const problems = (() => {
        try {
          parseChecklistConfig(
            { ...envOf(complete), [name]: "pw:api-value" },
            "/work",
          );
        } catch (error) {
          if (error instanceof ChecklistConfigError) return error.problems;
        }
        return [];
      })();
      expect(problems).toEqual([
        `Unset ${name}. Its debug output prints passwords, request headers and the sign-in link.`,
      ]);
    },
  );

  test("reads a complete environment, defaulting each Authentik login to the email and the report to the current directory", () => {
    const config = parseChecklistConfig(envOf(complete), "/work");
    expect(config.resolayUrl.href).toBe("https://resolay.example.test/");
    expect(config.access).toBeNull();
    expect(config.breakGlass).toEqual({
      email: "root@example.test",
      password: "break-glass-password",
      totp: {
        variable: "AUTHENTIK_CHECKLIST_BREAK_GLASS_TOTP_SECRET",
        secret: null,
      },
      authentik: {
        label: "break-glass admin",
        variablePrefix: "AUTHENTIK_CHECKLIST_BREAK_GLASS_",
        login: "root@example.test",
        password: "break-glass-authentik",
      },
    });
    expect(config.secondAdmin.authentik.login).toBe("second");
    expect(config.secondAdmin.authentik.label).toBe("second admin");
    expect(config.member.authentik.label).toBe("member");
    expect(config.newPerson2.authentik.label).toBe("new person 2");
    expect(config.newPerson1).toEqual({
      email: "new-1@example.test",
      authentik: {
        label: "new person 1",
        variablePrefix: "AUTHENTIK_CHECKLIST_NEW_PERSON_1_",
        login: "new-1@example.test",
        password: "new-1-authentik",
      },
    });
    expect(config.commands).toEqual({
      breakGlass: [
        "kubectl",
        "exec",
        "deploy/resolay",
        "--",
        "resolay-server",
        "admin",
        "break-glass",
      ],
      version: null,
      restartCount: null,
    });
    expect(config.outputDir).toBe("/work/authentik-checklist-report");
  });

  test("takes both service token values together", () => {
    const config = parseChecklistConfig(
      envOf({
        ...complete,
        CF_ACCESS_CLIENT_ID: "access-id",
        CF_ACCESS_CLIENT_SECRET: "access-secret",
      }),
      "/work",
    );
    expect(config.access).toEqual({
      clientId: "access-id",
      clientSecret: "access-secret",
    });
  });

  test("reads the setup key for each account and accepts the grouped key shown by Resolay", () => {
    const config = parseChecklistConfig(
      envOf({
        ...complete,
        ...totpSecrets,
        BREAK_GLASS_TOTP_SECRET: "GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ",
      }),
      "/work",
    );
    expect(config.breakGlass.totp.secret?.toString()).toBe(
      "12345678901234567890",
    );
    expect(config.secondAdmin.totp.secret?.toString()).toBe(
      "BBCDEFGHIJKLMNOPQRST",
    );
    expect(config.member.totp.secret?.toString()).toBe("ABCDEFGHIJKLMNOPQRST");
  });

  test("names a malformed setup key's variable without printing its value", () => {
    expect(
      problemsOf({ ...complete, MEMBER_TOTP_SECRET: "invalid-secret" }),
    ).toEqual([
      "AUTHENTIK_CHECKLIST_MEMBER_TOTP_SECRET must be a 32-character base32 setup key.",
    ]);
  });
});

describe("parseResolayUrl", () => {
  test("needs only the Resolay URL", () => {
    expect(
      parseResolayUrl(envOf({ RESOLAY_URL: "https://resolay.example.test" }))
        .origin,
    ).toBe("https://resolay.example.test");
  });

  test("names the variable when it is missing", () => {
    expect(() => parseResolayUrl({})).toThrow(
      "Set AUTHENTIK_CHECKLIST_RESOLAY_URL.",
    );
  });
});

test("the redirect URI of each checklist provider is its callback under the Resolay URL", () => {
  const url = new URL("https://resolay.example.test");
  expect([
    redirectUriOf(url, checklistProviders.authentik.slug),
    redirectUriOf(url, checklistProviders.genericOidc.slug),
  ]).toEqual([
    "https://resolay.example.test/api/v1/auth/sso/authentik-checklist/callback",
    "https://resolay.example.test/api/v1/auth/sso/authentik-checklist-oidc/callback",
  ]);
});

test("the secret inputs are the set values of the rows marked secret", () => {
  const secrets = secretInputsOf(
    envOf({
      ...complete,
      ...totpSecrets,
      CF_ACCESS_CLIENT_SECRET: "access-secret",
    }),
  );
  expect(secrets.sort()).toEqual(
    [
      "access-secret",
      "client-secret-value",
      "break-glass-password",
      "break-glass-authentik",
      "second-admin-password",
      "second-admin-authentik",
      "member-password-value",
      "member-authentik",
      "new-1-authentik",
      "new-2-authentik",
      ...Object.values(totpSecrets),
    ].sort(),
  );
});

test("TESTING.md lists every variable with whether it is required and secret", () => {
  const rows = readFileSync(new URL("../TESTING.md", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.startsWith(`| \`${envPrefix}`))
    .map((line) => line.split("|").map((cell) => cell.trim()))
    .map(([, name, required, secret, meaning]) => ({
      name,
      required,
      secret,
      meaning,
    }));
  const yesOrNo = (flag: boolean) => (flag ? "yes" : "no");
  expect(rows).toEqual(
    envSpec.map((row) => ({
      name: `\`${envPrefix}${row.name}\``,
      required: yesOrNo(row.required),
      secret: yesOrNo(row.secret),
      meaning: row.meaning,
    })),
  );
});
