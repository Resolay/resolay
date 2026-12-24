import { resolve } from "node:path";
import {
  Email,
  EmailDomain,
  type PresetId,
  type ProviderSlug,
  ssoCallbackRoute,
} from "@resolay/schema";
import { decodeBase32 } from "./authentik-checklist-totp.ts";

export const envPrefix = "AUTHENTIK_CHECKLIST_";

export type EnvSpec<Name extends string = string> = {
  name: Name;
  meaning: string;
  secret: boolean;
  required: boolean;
};

type AccountPrefix = "BREAK_GLASS" | "SECOND_ADMIN" | "MEMBER";
type NewcomerPrefix = "NEW_PERSON_1" | "NEW_PERSON_2";

function accountRows<const Prefix extends AccountPrefix>(
  prefix: Prefix,
  who: string,
) {
  return [
    {
      name: `${prefix}_EMAIL` as const,
      meaning: `Email of ${who}, in Resolay and in Authentik.`,
      secret: false,
      required: true,
    },
    {
      name: `${prefix}_PASSWORD` as const,
      meaning: `Resolay password of ${who}.`,
      secret: true,
      required: true,
    },
    {
      name: `${prefix}_TOTP_SECRET` as const,
      meaning: `Base32 setup key for ${who}. Required if the Resolay account has two-factor authentication on.`,
      secret: true,
      required: false,
    },
    {
      name: `${prefix}_AUTHENTIK_PASSWORD` as const,
      meaning: `Authentik password of the Authentik user with that email.`,
      secret: true,
      required: true,
    },
    {
      name: `${prefix}_AUTHENTIK_LOGIN` as const,
      meaning: "Authentik username of that user. Defaults to the email.",
      secret: false,
      required: false,
    },
  ] satisfies EnvSpec[];
}

function newcomerRows<const Prefix extends NewcomerPrefix>(
  prefix: Prefix,
  step: string,
) {
  return [
    {
      name: `${prefix}_EMAIL` as const,
      meaning: `Email of an Authentik user in JIT_DOMAIN with no Resolay account, for ${step}.`,
      secret: false,
      required: true,
    },
    {
      name: `${prefix}_AUTHENTIK_PASSWORD` as const,
      meaning: "Authentik password of that user.",
      secret: true,
      required: true,
    },
    {
      name: `${prefix}_AUTHENTIK_LOGIN` as const,
      meaning: "Authentik username of that user. Defaults to the email.",
      secret: false,
      required: false,
    },
  ] satisfies EnvSpec[];
}

export const envSpec = [
  {
    name: "RESOLAY_URL",
    meaning: "Public URL of the Resolay instance.",
    secret: false,
    required: true,
  },
  {
    name: "CF_ACCESS_CLIENT_ID",
    meaning:
      "Client ID of the service token, when an access proxy that takes a service token is in front of Resolay. It is sent as CF-Access-Client-Id. Set both service token values or neither.",
    secret: true,
    required: false,
  },
  {
    name: "CF_ACCESS_CLIENT_SECRET",
    meaning:
      "Client secret of that service token. It is sent as CF-Access-Client-Secret.",
    secret: true,
    required: false,
  },
  {
    name: "AUTHENTIK_URL",
    meaning: "Base URL of Authentik.",
    secret: false,
    required: true,
  },
  {
    name: "APPLICATION_SLUG",
    meaning:
      "Slug of the Authentik application that uses the OAuth2/OpenID provider.",
    secret: false,
    required: true,
  },
  {
    name: "CLIENT_ID",
    meaning: "Client ID of the Authentik provider.",
    secret: false,
    required: true,
  },
  {
    name: "CLIENT_SECRET",
    meaning: "Client secret of the Authentik provider.",
    secret: true,
    required: true,
  },
  {
    name: "EMAIL_TRUST",
    meaning: "Email trust of both checklist providers: claim or always.",
    secret: false,
    required: true,
  },
  {
    name: "JIT_DOMAIN",
    meaning:
      "The one allowed email domain for just-in-time provisioning on both checklist providers.",
    secret: false,
    required: true,
  },
  ...accountRows("BREAK_GLASS", "the break-glass admin"),
  ...accountRows("SECOND_ADMIN", "a second admin"),
  ...accountRows("MEMBER", "a member"),
  ...newcomerRows("NEW_PERSON_1", "step 1"),
  ...newcomerRows("NEW_PERSON_2", "step 8"),
  {
    name: "BREAK_GLASS_COMMAND",
    meaning:
      "JSON array of strings: the command that runs resolay-server admin break-glass in the server. The checklist appends --email and the break-glass email.",
    secret: false,
    required: true,
  },
  {
    name: "VERSION_COMMAND",
    meaning:
      "JSON array of strings: a command that prints what resolay-server version prints.",
    secret: false,
    required: false,
  },
  {
    name: "RESTART_COUNT_COMMAND",
    meaning:
      "JSON array of strings: a command that prints the restart count of the server pod, or several counts separated by spaces.",
    secret: false,
    required: false,
  },
  {
    name: "OUTPUT_DIR",
    meaning:
      "Directory for the report. Defaults to authentik-checklist-report in the current directory.",
    secret: false,
    required: false,
  },
  {
    name: "WAIT_SECONDS",
    meaning: "Seconds to wait. Unset, 20 for a page and 30 for an API answer.",
    secret: false,
    required: false,
  },
] as const satisfies readonly EnvSpec[];

export type EnvName = (typeof envSpec)[number]["name"];

export function variable(name: EnvName): string {
  return `${envPrefix}${name}`;
}

export type Command = readonly [string, ...string[]];

export type EmailTrustChoice = "claim" | "always";

const accountLabels = {
  BREAK_GLASS: "break-glass admin",
  SECOND_ADMIN: "second admin",
  MEMBER: "member",
  NEW_PERSON_1: "new person 1",
  NEW_PERSON_2: "new person 2",
} as const;

export type AuthentikUser = {
  label: (typeof accountLabels)[AccountPrefix | NewcomerPrefix];
  variablePrefix: string;
  login: string;
  password: string;
};

export type Person = { email: Email; authentik: AuthentikUser };

export type Account = Person & {
  password: string;
  totp: { variable: string; secret: Buffer | null };
};

export type AccessToken = { clientId: string; clientSecret: string };

export type ChecklistConfig = {
  resolayUrl: URL;
  access: AccessToken | null;
  authentik: {
    url: URL;
    applicationSlug: string;
    clientId: string;
    clientSecret: string;
  };
  emailTrust: EmailTrustChoice;
  jitDomain: string;
  breakGlass: Account;
  secondAdmin: Account;
  member: Account;
  newPerson1: Person;
  newPerson2: Person;
  commands: {
    breakGlass: Command;
    version: Command | null;
    restartCount: Command | null;
  };
  outputDir: string;
};

export class ChecklistConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(problems.join("\n"));
    this.name = "ChecklistConfigError";
    this.problems = problems;
  }
}

export type ProviderSpec = {
  slug: ProviderSlug;
  preset: PresetId;
  displayName: string;
};

export const checklistProviders = {
  authentik: {
    slug: "authentik-checklist" as ProviderSlug,
    preset: "authentik-oidc",
    displayName: "Authentik checklist",
  },
  genericOidc: {
    slug: "authentik-checklist-oidc" as ProviderSlug,
    preset: "generic-oidc",
    displayName: "Authentik checklist OIDC",
  },
} as const satisfies Record<string, ProviderSpec>;

export function redirectUriOf(resolayUrl: URL, slug: ProviderSlug): string {
  return new URL(ssoCallbackRoute.path.replace("{slug}", slug), resolayUrl)
    .href;
}

export function issuerOf(authentikUrl: URL, applicationSlug: string): string {
  return `${authentikUrl.href.replace(/\/+$/, "")}/application/o/${applicationSlug}/`;
}

export function secretInputsOf(env: NodeJS.ProcessEnv): string[] {
  return envSpec
    .filter((row) => row.secret)
    .map((row) => env[variable(row.name)])
    .filter((value): value is string => value !== undefined && value !== "");
}

type Reader = {
  text(name: EnvName): string | undefined;
  problem(message: string): void;
};

function readerOf(env: NodeJS.ProcessEnv, wanted: readonly EnvName[]) {
  const problems: string[] = [];
  const missing = envSpec
    .filter((row) => row.required && wanted.includes(row.name))
    .map((row) => row.name)
    .filter((name) => !env[variable(name)]);
  const reader: Reader = {
    text: (name) => env[variable(name)] || undefined,
    problem: (message) => problems.push(message),
  };
  return {
    reader,
    finish(): void {
      const all = [
        ...(missing.length === 0
          ? []
          : [`Set ${missing.map(variable).join(", ")}.`]),
        ...problems,
      ];
      if (all.length > 0) throw new ChecklistConfigError(all);
    },
  };
}

function originOf(reader: Reader, name: EnvName): URL | null {
  const text = reader.text(name);
  if (text === undefined) return null;
  const url = URL.parse(text);
  if (
    url === null ||
    !["http:", "https:"].includes(url.protocol) ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    reader.problem(
      `${variable(name)} must be an origin such as https://resolay.example.test, with no path, query or credentials.`,
    );
    return null;
  }
  return new URL(url.origin);
}

function baseUrlOf(reader: Reader, name: EnvName): URL | null {
  const text = reader.text(name);
  if (text === undefined) return null;
  const url = URL.parse(text);
  if (
    url === null ||
    !["http:", "https:"].includes(url.protocol) ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    reader.problem(
      `${variable(name)} must be an http or https URL such as https://auth.example.test, with no query.`,
    );
    return null;
  }
  return url;
}

function commandOf(reader: Reader, name: EnvName): Command | null {
  const text = reader.text(name);
  if (text === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (
    Array.isArray(parsed) &&
    parsed.length > 0 &&
    parsed.every((part) => typeof part === "string" && part !== "")
  ) {
    return parsed as unknown as Command;
  }
  reader.problem(
    `${variable(name)} must be a JSON array of strings, such as ["kubectl","exec","-n","<namespace>","deploy/resolay","--","resolay-server","admin","break-glass"].`,
  );
  return null;
}

function emailOf(reader: Reader, name: EnvName): Email | null {
  const text = reader.text(name);
  if (text === undefined) return null;
  const parsed = Email.safeParse(text);
  if (parsed.success) return parsed.data;
  reader.problem(`${variable(name)} must be an email address.`);
  return null;
}

function authentikUserOf(
  reader: Reader,
  prefix: AccountPrefix | NewcomerPrefix,
  email: Email | null,
): AuthentikUser | null {
  const password = reader.text(`${prefix}_AUTHENTIK_PASSWORD`);
  const login = reader.text(`${prefix}_AUTHENTIK_LOGIN`) ?? email;
  if (password === undefined || login === null) return null;
  return {
    label: accountLabels[prefix],
    variablePrefix: `${envPrefix}${prefix}_`,
    login,
    password,
  };
}

function accountOf(reader: Reader, prefix: AccountPrefix): Account | null {
  const email = emailOf(reader, `${prefix}_EMAIL`);
  const password = reader.text(`${prefix}_PASSWORD`);
  const authentik = authentikUserOf(reader, prefix, email);
  const totpName = `${prefix}_TOTP_SECRET` as const;
  const rawSecret = reader.text(totpName);
  const setupKey = rawSecret?.replace(/\s/g, "");
  let secret: Buffer | null = null;
  if (setupKey !== undefined) {
    if (/^[A-Z2-7]{32}$/i.test(setupKey)) {
      secret = decodeBase32(setupKey.toUpperCase());
    } else {
      reader.problem(
        `${variable(totpName)} must be a 32-character base32 setup key.`,
      );
    }
  }
  if (email === null || password === undefined || authentik === null) {
    return null;
  }
  return {
    email,
    password,
    authentik,
    totp: { variable: variable(totpName), secret },
  };
}

function newcomerOf(
  reader: Reader,
  prefix: NewcomerPrefix,
  jitDomain: string | null,
): Person | null {
  const email = emailOf(reader, `${prefix}_EMAIL`);
  const authentik = authentikUserOf(reader, prefix, email);
  if (
    email !== null &&
    jitDomain !== null &&
    email.slice(email.lastIndexOf("@") + 1) !== jitDomain
  ) {
    reader.problem(
      `${variable(`${prefix}_EMAIL`)} must be in ${variable("JIT_DOMAIN")}, ${jitDomain}, so that just-in-time provisioning admits the person.`,
    );
    return null;
  }
  if (email === null || authentik === null) return null;
  return { email, authentik };
}

function accessOf(reader: Reader): AccessToken | null {
  const clientId = reader.text("CF_ACCESS_CLIENT_ID");
  const clientSecret = reader.text("CF_ACCESS_CLIENT_SECRET");
  if (clientId !== undefined && clientSecret !== undefined) {
    return { clientId, clientSecret };
  }
  if (clientId !== undefined) {
    reader.problem(
      `Set ${variable("CF_ACCESS_CLIENT_SECRET")} too, or unset ${variable("CF_ACCESS_CLIENT_ID")}.`,
    );
  }
  if (clientSecret !== undefined) {
    reader.problem(
      `Set ${variable("CF_ACCESS_CLIENT_ID")} too, or unset ${variable("CF_ACCESS_CLIENT_SECRET")}.`,
    );
  }
  return null;
}

function emailTrustOf(reader: Reader): EmailTrustChoice | null {
  const text = reader.text("EMAIL_TRUST");
  if (text === undefined) return null;
  if (text === "claim" || text === "always") return text;
  reader.problem(`${variable("EMAIL_TRUST")} must be claim or always.`);
  return null;
}

function jitDomainOf(reader: Reader): string | null {
  const text = reader.text("JIT_DOMAIN");
  if (text === undefined) return null;
  const parsed = EmailDomain.safeParse(text);
  if (parsed.success) return parsed.data;
  reader.problem(
    `${variable("JIT_DOMAIN")} must be a domain such as example.test.`,
  );
  return null;
}

export const debugVariablesThatPrintSecrets = [
  "DEBUG",
  "PWDEBUG",
  "NODE_DEBUG",
] as const;

export function parseResolayUrl(env: NodeJS.ProcessEnv): URL {
  const { reader, finish } = readerOf(env, ["RESOLAY_URL"]);
  const url = originOf(reader, "RESOLAY_URL");
  finish();
  return url as URL;
}

export function parseChecklistConfig(
  env: NodeJS.ProcessEnv,
  cwd: string,
): ChecklistConfig {
  const { reader, finish } = readerOf(
    env,
    envSpec.map((row) => row.name),
  );
  const resolayUrl = originOf(reader, "RESOLAY_URL");
  const access = accessOf(reader);
  const authentikUrl = baseUrlOf(reader, "AUTHENTIK_URL");
  const applicationSlug = reader.text("APPLICATION_SLUG");
  const clientId = reader.text("CLIENT_ID");
  const clientSecret = reader.text("CLIENT_SECRET");
  const emailTrust = emailTrustOf(reader);
  const jitDomain = jitDomainOf(reader);
  const breakGlass = accountOf(reader, "BREAK_GLASS");
  const secondAdmin = accountOf(reader, "SECOND_ADMIN");
  const member = accountOf(reader, "MEMBER");
  const newPerson1 = newcomerOf(reader, "NEW_PERSON_1", jitDomain);
  const newPerson2 = newcomerOf(reader, "NEW_PERSON_2", jitDomain);
  const breakGlassCommand = commandOf(reader, "BREAK_GLASS_COMMAND");
  const version = commandOf(reader, "VERSION_COMMAND");
  const restartCount = commandOf(reader, "RESTART_COUNT_COMMAND");
  const outputDir = resolve(
    cwd,
    reader.text("OUTPUT_DIR") ?? "authentik-checklist-report",
  );
  if (!/^([1-9]\d{0,2})?$/.test(reader.text("WAIT_SECONDS") ?? ""))
    reader.problem(`${variable("WAIT_SECONDS")} must be an integer, 1 to 999.`);
  const emails = [breakGlass, secondAdmin, member, newPerson1, newPerson2]
    .filter((person) => person !== null)
    .map((person) => person.email.toLowerCase());
  if (new Set(emails).size !== emails.length) {
    reader.problem(
      `The five ${envPrefix}*_EMAIL variables must name five different people.`,
    );
  }
  for (const name of debugVariablesThatPrintSecrets) {
    if (env[name]) {
      reader.problem(
        `Unset ${name}. Its debug output prints passwords, request headers and the sign-in link.`,
      );
    }
  }
  finish();
  return {
    resolayUrl,
    access,
    authentik: { url: authentikUrl, applicationSlug, clientId, clientSecret },
    emailTrust,
    jitDomain,
    breakGlass,
    secondAdmin,
    member,
    newPerson1,
    newPerson2,
    commands: { breakGlass: breakGlassCommand, version, restartCount },
    outputDir,
  } as ChecklistConfig;
}
