import { randomInt } from "node:crypto";
import { fileURLToPath } from "node:url";
import { passphrases } from "./passphrases.ts";

export const serverEntry = fileURLToPath(
  new URL("../../server/dist/cli/main.js", import.meta.url),
);

export const serverUrl = new URL(
  `http://127.0.0.1:${process.env.RESOLAY_E2E_PORT ?? "4319"}`,
);

export const trustedProxy = serverUrl.hostname;

export const forwardedFor = "x-forwarded-for";

export function ownAddress(): string {
  const group = () => randomInt(1, 0x10000).toString(16);
  return `2001:db8:${group()}:${group()}::1`;
}

export const anAddressOfItsOwn = /^2001:db8:[0-9a-f]{1,4}:[0-9a-f]{1,4}::1$/;

export const setupToken = "e2e-setup-token-0123456789";

export const secretKeyVariable = "RESOLAY_E2E_SECRET_KEY";

export const databaseUrlVariable = "RESOLAY_E2E_DATABASE_URL";

export const runVariable = "RESOLAY_E2E_RUN";

export const runDirectoryVariable = "RESOLAY_E2E_RUN_DIRECTORY";

export function runDirectory(): string {
  return process.env[runDirectoryVariable] as string;
}

export const workspaceName = "Acme";

export const workspaceSetupLock = "the workspace setup";

export const admin = {
  displayName: "Ada Admin",
  handle: "ada",
  email: "ada@example.test",
  password: passphrases.admin,
};
