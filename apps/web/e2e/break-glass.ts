import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  databaseUrlVariable,
  secretKeyVariable,
  serverEntry,
  serverUrl,
} from "./instance.ts";

export async function breakGlassLink(email: string): Promise<string> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [serverEntry, "admin", "break-glass", "--email", email],
    {
      env: {
        ...process.env,
        DATABASE_URL: process.env[databaseUrlVariable],
        RESOLAY_PUBLIC_URL: serverUrl.origin,
        RESOLAY_SECRET_KEY: process.env[secretKeyVariable],
      },
    },
  );
  const link = /https?:\/\/\S+/.exec(stdout)?.[0];
  if (link === undefined) throw new Error(`No link in:\n${stdout}`);
  return link;
}
