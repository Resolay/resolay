import { vi } from "vitest";
import { runAdmin } from "../src/cli/admin.ts";
import type { Config } from "../src/config.ts";
import { parseTrustedProxies } from "../src/http/client-address.ts";
import { loopbackAllowed, publicUrl, secretKey } from "./client.ts";

function configFor(url: string): Config {
  return {
    databaseUrl: url,
    publicUrl,
    secretKey,
    role: "all",
    egressAllow: loopbackAllowed,
    setupToken: null,
    trustedProxies: parseTrustedProxies(undefined),
    migrateOnStart: false,
    databaseConnectRetry: { attempts: 1, waitSeconds: 0 },
    email: null,
    oauthSignIn: true,
    oauthClientRegistration: false,
    port: 0,
  };
}

export async function runAdminCommand(
  url: string,
  argv: string[],
): Promise<string> {
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await runAdmin(configFor(url), argv);
    return write.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    write.mockRestore();
  }
}
