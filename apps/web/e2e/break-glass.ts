import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  databaseUrlVariable,
  secretKeyVariable,
  serverEntry,
  serverUrl,
} from "./instance.ts";

async function runAdminCommand(args: readonly string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [serverEntry, "admin", ...args],
    {
      env: {
        ...process.env,
        DATABASE_URL: process.env[databaseUrlVariable],
        RESOLAY_PUBLIC_URL: serverUrl.origin,
        RESOLAY_SECRET_KEY: process.env[secretKeyVariable],
      },
    },
  );
  return stdout;
}

export async function breakGlassLink(email: string): Promise<string> {
  const stdout = await runAdminCommand(["break-glass", "--email", email]);
  const link = /https?:\/\/\S+/.exec(stdout)?.[0];
  if (link === undefined) throw new Error(`No link in:\n${stdout}`);
  return link;
}

export async function resetTwoFactorFromTheShell(email: string): Promise<void> {
  const stdout = await runAdminCommand(["reset-totp", "--email", email]);
  if (!stdout.includes("Turned off two-factor authentication")) {
    throw new Error(`Two-factor authentication was not reset:\n${stdout}`);
  }
}
