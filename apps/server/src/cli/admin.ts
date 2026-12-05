import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import {
  DisplayName,
  Email,
  Handle,
  LocalLogin,
  Password,
  WorkspaceName,
} from "@resolay/schema";
import { eq } from "drizzle-orm";
import pg from "pg";
import { z } from "zod";
import { audit } from "../auth/audit.ts";
import { hashPassword, randomBase62 } from "../auth/secrets.ts";
import { endSessionsOf } from "../auth/sessions.ts";
import { bootstrapWorkspace } from "../auth/setup.ts";
import type { Config } from "../config.ts";
import { type Database, database } from "../db/client.ts";
import { appUser } from "../db/schema.ts";
import { createUser } from "../db/users.ts";
import { readWorkspace, updateWorkspaceSettings } from "../db/workspace.ts";

export const adminCommands = [
  "resolay-server admin create --email <email> --handle <handle> [--display-name <name>] [--workspace-name <name>] [--password-stdin]",
  "resolay-server admin reset-password --email <email> [--password-stdin]",
  "resolay-server admin set-policy --local-login <all|admins>",
];

const generatedPasswordLength = 24;

export class UsageError extends Error {}

const options = {
  email: { type: "string" },
  handle: { type: "string" },
  "display-name": { type: "string" },
  "workspace-name": { type: "string" },
  "password-stdin": { type: "boolean" },
  "local-login": { type: "string" },
} as const;

function parseOption<Schema extends z.ZodType>(
  schema: Schema,
  name: string,
  value: unknown,
): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new UsageError(`--${name}: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

async function choosePassword(
  fromStdin: boolean | undefined,
): Promise<{ password: string; generated: boolean }> {
  if (fromStdin) {
    const password = (await text(process.stdin)).replace(/\r?\n$/, "");
    return {
      password: parseOption(Password, "password-stdin", password),
      generated: false,
    };
  }
  return {
    password: randomBase62().slice(0, generatedPasswordLength),
    generated: true,
  };
}

function report(lines: string[]): void {
  process.stdout.write(`${lines.join("\n")}\n`);
}

export async function runAdmin(
  config: Config,
  argv: readonly string[],
): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: [...rest], options, strict: true });
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  try {
    const db = database(pool);
    switch (command) {
      case "create":
        return await createAdmin(db, values);
      case "reset-password":
        return await resetPassword(db, values);
      case "set-policy":
        return await setPolicy(db, values);
      default:
        throw new UsageError(`Usage:\n  ${adminCommands.join("\n  ")}`);
    }
  } finally {
    await pool.end();
  }
}

type Values = { [Key in keyof typeof options]?: string | boolean | undefined };

async function createAdmin(db: Database, values: Values): Promise<void> {
  const email = parseOption(Email, "email", values.email);
  const handle = parseOption(Handle, "handle", values.handle);
  const displayName = parseOption(
    DisplayName,
    "display-name",
    values["display-name"] ?? handle,
  );
  const { password, generated } = await choosePassword(
    values["password-stdin"] === true,
  );
  const admin = { email, handle, displayName, password };
  const shownPassword = generated ? [`Password: ${password}`] : [];

  if (!(await readWorkspace(db))) {
    const workspaceName = parseOption(
      WorkspaceName,
      "workspace-name",
      values["workspace-name"] ?? "Resolay",
    );
    const result = await bootstrapWorkspace(
      db,
      { workspaceName, admin },
      { kind: "shell" },
    );
    if (result.outcome === "complete") {
      return report([
        `Created the workspace and its break-glass admin ${email}.`,
        ...shownPassword,
      ]);
    }
  }

  const created = await createUser(db, {
    email,
    handle,
    displayName,
    role: "admin",
    passwordHash: await hashPassword(password),
    breakGlass: false,
  });
  if (!created.created)
    throw new UsageError(`Cannot create: ${created.conflict}`);
  await audit(db, {
    action: "admin-create",
    outcome: "success",
    userId: created.user.id,
    detail: { via: "shell" },
  });
  report([`Created the admin ${email}.`, ...shownPassword]);
}

async function resetPassword(db: Database, values: Values): Promise<void> {
  const email = parseOption(Email, "email", values.email);
  const { password, generated } = await choosePassword(
    values["password-stdin"] === true,
  );
  const passwordHash = await hashPassword(password);
  const updated = await db.transaction(async (tx) => {
    const [user] = await tx
      .update(appUser)
      .set({ passwordHash })
      .where(eq(appUser.email, email))
      .returning({ id: appUser.actorId });
    if (!user) return false;
    await endSessionsOf(tx, user.id);
    await audit(tx, {
      action: "reset-password",
      outcome: "success",
      userId: user.id,
      detail: { via: "shell" },
    });
    return true;
  });
  if (!updated) throw new UsageError(`No user has the email ${email}.`);
  report([
    `Reset the password of ${email} and ended their sessions.`,
    ...(generated ? [`Password: ${password}`] : []),
  ]);
}

async function setPolicy(db: Database, values: Values): Promise<void> {
  const localLogin = parseOption(
    LocalLogin,
    "local-login",
    values["local-login"],
  );
  await db.transaction(async (tx) => {
    await updateWorkspaceSettings(tx, { localLogin });
    await audit(tx, {
      action: "set-policy",
      outcome: "success",
      detail: { localLogin, via: "shell" },
    });
  });
  report([`Password sign-in is now open to: ${localLogin}.`]);
}
