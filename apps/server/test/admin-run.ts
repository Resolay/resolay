import pg from "pg";
import { vi } from "vitest";
import { runAdmin } from "../src/cli/admin.ts";
import type { Config } from "../src/config.ts";
import { parseTrustedProxies } from "../src/http/client-address.ts";
import { loopbackAllowed, publicUrl, secretKey } from "./client.ts";
import { withTestConnections } from "./database.ts";

const connectionsPerAdminCommand = new pg.Pool().options.max;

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
    port: 0,
  };
}

export async function runAdminCommand(
  url: string,
  argv: string[],
): Promise<string> {
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await withTestConnections(connectionsPerAdminCommand, () =>
      runAdmin(configFor(url), argv),
    );
    return write.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    write.mockRestore();
  }
}
