import { fileURLToPath } from "node:url";
import { passphrases } from "./passphrases.ts";

export const serverEntry = fileURLToPath(
  new URL("../../server/dist/cli/main.js", import.meta.url),
);

export const serverUrl = new URL(
  `http://127.0.0.1:${process.env.RESOLAY_E2E_PORT ?? "4319"}`,
);

export const pushServiceAddress = "203.0.113.7";

export const trustedProxy = serverUrl.hostname;

export const forwardedFor = "x-forwarded-for";

const worker = Number(process.env.TEST_WORKER_INDEX ?? 0) + 1;
let next = 0;
let address = 0;

export function uniqueSuffix(width = 6) {
  return `${worker.toString(32)}x${(++next).toString(32)}`.padStart(width, "0");
}

export function ownAddress(): string {
  return `2001:db8:${worker.toString(16)}:${(++address).toString(16)}::1`;
}

export const anAddressOfItsOwn = /^2001:db8:[0-9a-f]{1,4}:[0-9a-f]{1,4}::1$/;

export const setupToken = "e2e-setup-token-0123456789";

export const secretKeyVariable = "RESOLAY_E2E_SECRET_KEY";

export const databaseUrlVariable = "RESOLAY_E2E_DATABASE_URL";

export const runVariable = "RESOLAY_E2E_RUN";

export const workspaceName = "Acme";

export const workspaceSetupLock = "the workspace setup";

export const admin = {
  displayName: "Ada Admin",
  handle: "ada",
  email: "ada@example.test",
  password: passphrases.admin,
};
