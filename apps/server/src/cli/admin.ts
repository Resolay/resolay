import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import {
  DisplayName,
  Email,
  Handle,
  Password,
  WorkspaceName,
} from "@resolay/schema";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import pg from "pg";
import { z } from "zod";
import { audit } from "../auth/audit.ts";
import { hashPassword, randomBase62 } from "../auth/secrets.ts";
import { endAccessOf } from "../auth/sessions.ts";
import { bootstrapWorkspace } from "../auth/setup.ts";
import {
  adminRefusal,
  issueSignInLink,
  signInLinkLifetimeMinutes,
  signInLinkUrl,
} from "../auth/sign-in-link.ts";
import { turnOffTotp } from "../auth/totp.ts";
import type { Config } from "../config.ts";
import { type Database, database, type Transaction } from "../db/client.ts";
import { deactivateActor } from "../db/deactivation.ts";
import { lockUserAccount, lockUserAccounts } from "../db/locks.ts";
import { renewRestoreGeneration } from "../db/planning-tag.ts";
import { actor, appUser, userIdentity } from "../db/schema.ts";
import {
  type CreateUserResult,
  createUser,
  findUser,
  toUser,
  usersQuery,
} from "../db/users.ts";
import { readWorkspace } from "../db/workspace.ts";
import { actorChanged, actorCreated } from "../events/actor-events.ts";
import { systemActor, transactWithEvents } from "../events/log.ts";
import { rotateVapidKeyCommand, rotateVapidKeys } from "../push/vapid.ts";
import type { SecretKey } from "../secret-box.ts";

export const adminCommands = [
  "resolay-server admin create --email <email> --handle <handle> [--display-name <name>] [--workspace-name <name>] [--password-stdin]",
  "resolay-server admin reset-password --email <email> [--password-stdin]",
  "resolay-server admin reset-totp --email <email>",
  "resolay-server admin break-glass --email <email>",
  "resolay-server admin transfer-break-glass --to <email>",
  "resolay-server admin deactivate --email <email>",
  rotateVapidKeyCommand,
  "resolay-server admin mark-restored",
];

const generatedPasswordLength = 24;

export class UsageError extends Error {}

const options = {
  email: { type: "string" },
  handle: { type: "string" },
  "display-name": { type: "string" },
  "workspace-name": { type: "string" },
  "password-stdin": { type: "boolean" },
  to: { type: "string" },
} as const;

type Values = ReturnType<
  typeof parseArgs<{ args: string[]; options: typeof options; strict: true }>
>["values"];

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
      case "reset-totp":
        return await resetTotp(db, values);
      case "break-glass":
        return await breakGlass(db, config.publicUrl, values);
      case "transfer-break-glass":
        return await transferBreakGlass(db, values);
      case "deactivate":
        return await deactivate(db, values);
      case "rotate-vapid-key":
        return await rotateVapidKey(db, config.secretKey);
      case "mark-restored":
        return await markRestored(db);
      default:
        throw new UsageError(`Usage:\n  ${adminCommands.join("\n  ")}`);
    }
  } finally {
    await pool.end();
  }
}

async function createAdmin(db: Database, values: Values): Promise<void> {
  const email = parseOption(Email, "email", values.email);
  const handle = parseOption(Handle, "handle", values.handle);
  const displayName = parseOption(
    DisplayName,
    "display-name",
    values["display-name"] ?? handle,
  );
  const { password, generated } = await choosePassword(
    values["password-stdin"],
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

  const passwordHash = await hashPassword(password);
  const { result: created } = await transactWithEvents<CreateUserResult>(
    db,
    async (tx) => {
      const created = await createUser(tx, {
        email,
        emailTrusted: true,
        handle,
        displayName,
        role: "admin",
        owner: true,
        passwordHash,
        breakGlass: false,
      });
      if (!created.created) return { result: created, events: [] };
      await audit(tx, {
        action: "adminCreate",
        outcome: "success",
        actorId: null,
        userId: created.user.id,
        detail: { via: "shell" },
      });
      return {
        result: created,
        events: [actorCreated(await systemActor(tx), created.user)],
      };
    },
  );
  if (!created.created) {
    throw new UsageError(`Cannot create: ${created.conflict}`);
  }
  report([`Created the owner ${email}.`, ...shownPassword]);
}

async function resetPassword(db: Database, values: Values): Promise<void> {
  const email = parseOption(Email, "email", values.email);
  const { password, generated } = await choosePassword(
    values["password-stdin"],
  );
  const passwordHash = await hashPassword(password);
  const updated = await db.transaction(async (tx) => {
    const user = await lockAccountByEmail(tx, email);
    if (!user) return false;
    await tx
      .update(appUser)
      .set({ passwordHash })
      .where(eq(appUser.actorId, user.id));
    await endAccessOf(tx, user.id, { by: null, reason: "password-reset" });
    await audit(tx, {
      action: "resetPassword",
      outcome: "success",
      actorId: null,
      userId: user.id,
      detail: { via: "shell" },
    });
    return true;
  });
  if (!updated) throw new UsageError(`No user has the email ${email}.`);
  report([
    `Reset the password of ${email}, ended their sessions, revoked their personal access tokens, and ended the app connections they approved.`,
    ...(generated ? [`Password: ${password}`] : []),
  ]);
}

async function resetTotp(db: Database, values: Values): Promise<void> {
  const email = parseOption(Email, "email", values.email);
  const outcome = await db.transaction(async (tx) => {
    const user = await lockAccountByEmail(tx, email);
    if (!user) return "unknown";
    if (!(await turnOffTotp(tx, user.id))) return "off";
    await audit(tx, {
      action: "totpReset",
      outcome: "success",
      actorId: null,
      userId: user.id,
      detail: { via: "shell" },
    });
    return "reset";
  });
  switch (outcome) {
    case "unknown":
      throw new UsageError(`No user has the email ${email}.`);
    case "off":
      throw new UsageError(
        `${email} does not have two-factor authentication on.`,
      );
    case "reset":
      report([
        `Turned off two-factor authentication for ${email} and deleted their recovery codes.`,
      ]);
  }
}

async function breakGlass(
  db: Database,
  publicUrl: URL,
  values: Values,
): Promise<void> {
  const email = parseOption(Email, "email", values.email);
  const link = await db.transaction(async (tx) => {
    const account = await lockAccountByEmail(tx, email);
    if (!account) throw new UsageError(`No user has the email ${email}.`);
    switch (adminRefusal(account)) {
      case "deactivated":
        throw new UsageError(`${email} is deactivated.`);
      case "not-admin":
        throw new UsageError(
          `${email} is not an admin. Sign-in links are for admins only.`,
        );
    }
    const token = await issueSignInLink(tx, account.id);
    await audit(tx, {
      action: "breakGlass",
      outcome: "success",
      actorId: null,
      userId: account.id,
      detail: { via: "shell" },
    });
    return { token, owner: account.owner };
  });
  report([
    `Sign-in link for ${email}, valid for ${signInLinkLifetimeMinutes} minutes and usable once:`,
    signInLinkUrl(publicUrl, link.token),
    ...(link.owner ? [] : [`${email} is an admin and not a workspace owner.`]),
  ]);
}

async function lockAccountByEmail(tx: Transaction, email: Email) {
  const [owner] = await tx
    .select({ id: appUser.actorId })
    .from(appUser)
    .where(eq(appUser.email, email));
  if (!owner) return undefined;
  await lockUserAccount(tx, owner.id, "change");
  const [account] = await usersQuery(tx).where(
    and(eq(appUser.actorId, owner.id), eq(appUser.email, email)),
  );
  return account;
}

async function lockBreakGlassTransfer(tx: Transaction, email: Email) {
  const [target] = await tx
    .select({ id: appUser.actorId })
    .from(appUser)
    .where(eq(appUser.email, email));
  if (!target) {
    return { target: undefined, previous: undefined, holderMoved: false };
  }
  const [holder] = await tx
    .select({ id: appUser.actorId })
    .from(appUser)
    .where(eq(appUser.breakGlass, true));
  const locked = [target.id, ...(holder ? [holder.id] : [])];
  await lockUserAccounts(tx, locked, "key-change");
  const [account] = await usersQuery(tx).where(
    and(eq(appUser.actorId, target.id), eq(appUser.email, email)),
  );
  const [previous] = await usersQuery(tx).where(eq(appUser.breakGlass, true));
  const holderMoved = previous !== undefined && !locked.includes(previous.id);
  return { target: account, previous, holderMoved };
}

async function transferBreakGlass(db: Database, values: Values): Promise<void> {
  const email = parseOption(Email, "to", values.to);
  const { result: outcome } = await transactWithEvents<string | null>(
    db,
    async (tx) => {
      const refuse = (message: string) => ({ result: message, events: [] });
      const {
        target,
        previous: previousRow,
        holderMoved,
      } = await lockBreakGlassTransfer(tx, email);
      if (!target) return refuse(`No user has the email ${email}.`);
      if (holderMoved) {
        return refuse(
          "The break-glass admin changed while this ran. Run the command again.",
        );
      }
      if (target.deactivatedAt) return refuse(`${email} is deactivated.`);
      const [withPassword] = await tx
        .select({ id: appUser.actorId })
        .from(appUser)
        .where(
          and(eq(appUser.actorId, target.id), isNotNull(appUser.passwordHash)),
        );
      if (!withPassword) {
        return refuse(
          `${email} has no password. Run reset-password for it first.`,
        );
      }
      const [linked] = await tx
        .select({ id: userIdentity.id })
        .from(userIdentity)
        .where(eq(userIdentity.userId, target.id))
        .limit(1);
      if (linked) {
        return refuse(
          `${email} has linked single sign-on identities, and the break-glass admin never signs in through single sign-on. Unlink them first.`,
        );
      }
      const before = [previousRow, target].flatMap((row) =>
        row ? [toUser(row)] : [],
      );
      await tx
        .update(appUser)
        .set({ breakGlass: false })
        .where(eq(appUser.breakGlass, true));
      await tx
        .update(appUser)
        .set({ breakGlass: true, role: "admin", owner: true })
        .where(eq(appUser.actorId, target.id));
      await audit(tx, {
        action: "transferBreakGlass",
        outcome: "success",
        actorId: null,
        userId: target.id,
        detail: { from: previousRow?.id ?? null, via: "shell" },
      });
      const system = await systemActor(tx);
      const events = [];
      for (const user of before) {
        const after = await findUser(tx, user.id);
        if (after) events.push(...actorChanged(system, user, after));
      }
      return { result: null, events };
    },
  );
  if (outcome) throw new UsageError(outcome);
  report([`${email} is now the break-glass admin.`]);
}

async function lockDeactivation(tx: Transaction, email: Email) {
  const [target] = await tx
    .select({ id: appUser.actorId })
    .from(appUser)
    .where(eq(appUser.email, email));
  if (!target) return { account: undefined, lastOwner: false };
  const activeOwners = async () => {
    const owners = await tx
      .select({ id: appUser.actorId })
      .from(appUser)
      .innerJoin(actor, eq(actor.id, appUser.actorId))
      .where(and(appUser.owner, isNull(actor.deactivatedAt)));
    return owners.map(({ id }) => id);
  };
  const locked = [target.id, ...(await activeOwners())];
  await lockUserAccounts(tx, locked, "change");
  const [account] = await usersQuery(tx).where(
    and(eq(appUser.actorId, target.id), eq(appUser.email, email)),
  );
  const held = (await activeOwners()).filter((id) => locked.includes(id));
  const lastOwner = held.length === 1 && held[0] === target.id;
  return { account, lastOwner };
}

async function deactivate(db: Database, values: Values): Promise<void> {
  const email = parseOption(Email, "email", values.email);
  const { result: found } = await transactWithEvents(db, async (tx) => {
    const { account: row, lastOwner } = await lockDeactivation(tx, email);
    if (!row) return { result: false, events: [] };
    if (lastOwner) {
      throw new UsageError(
        `${email} is the last active owner. Make another person an owner first: on Members, or with \`admin transfer-break-glass\` or \`admin create\`.`,
      );
    }
    const before = toUser(row);
    const returned = await deactivateActor(tx, before, { by: null });
    await audit(tx, {
      action: "deactivate",
      outcome: "success",
      actorId: null,
      userId: before.id,
      detail: { via: "shell" },
    });
    const after = await findUser(tx, before.id);
    return {
      result: true,
      events: [
        ...(after ? actorChanged(await systemActor(tx), before, after) : []),
        ...returned,
      ],
    };
  });
  if (!found) throw new UsageError(`No user has the email ${email}.`);
  report([
    `Deactivated ${email}, ended their sessions, revoked their tokens, and ended the app connections they approved.`,
  ]);
}

async function rotateVapidKey(
  db: Database,
  secretKey: SecretKey,
): Promise<void> {
  const { deletedSubscriptions } = await rotateVapidKeys(db, secretKey);
  const subscriptions =
    deletedSubscriptions === 1 ? "subscription" : "subscriptions";
  report([
    `Replaced the VAPID key pair and deleted ${deletedSubscriptions} push ${subscriptions}. Each browser registers again the next time it opens Resolay.`,
  ]);
}

async function markRestored(db: Database): Promise<void> {
  if (!(await renewRestoreGeneration(db)))
    throw new UsageError("There is no workspace yet.");
  report([
    "Marked the database as restored. Planning changes prepared before this are refused.",
  ]);
}
