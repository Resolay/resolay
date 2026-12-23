import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startRun } from "../../server/test/owned.ts";
import {
  databaseUrlVariable,
  runDirectoryVariable,
  runVariable,
  secretKeyVariable,
  serverEntry,
  serverUrl,
  setupToken,
} from "./instance.ts";
import { claimPort, startInstance } from "./start-instance.ts";

const webIndex = fileURLToPath(new URL("../dist/index.html", import.meta.url));

export default async function globalSetup() {
  for (const built of [serverEntry, webIndex]) {
    if (!existsSync(built)) {
      throw new Error(`${built} is missing. Run pnpm build first.`);
    }
  }
  await claimPort(Number(serverUrl.port)).catch(() => {
    throw new Error(
      `Port ${serverUrl.port} is in use. Stop what listens there, or set RESOLAY_E2E_PORT.`,
    );
  });
  process.on("SIGTERM", () => process.emit("SIGINT", "SIGINT"));
  return startRun(
    "resolay-e2e-",
    { signals: ["SIGINT"], tearsDownOnSignal: true },
    async (own, runDirectory) => {
      process.env[runDirectoryVariable] = runDirectory;
      const instance = await startInstance({
        port: Number(serverUrl.port),
        publicUrl: serverUrl,
        setupToken,
      });
      own("the instance", instance.stop);
      process.env[secretKeyVariable] = instance.secretKey;
      process.env[databaseUrlVariable] = instance.databaseUrl;
      process.env[runVariable] = randomUUID();
    },
  );
}
