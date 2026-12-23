import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { reclaimAbandonedClusters } from "../../server/test/owned-cluster.ts";
import {
  databaseUrlVariable,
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
  reclaimAbandonedClusters();
  await claimPort(Number(serverUrl.port)).catch(() => {
    throw new Error(
      `Port ${serverUrl.port} is in use. Stop what listens there, or set RESOLAY_E2E_PORT.`,
    );
  });
  const instance = await startInstance({
    port: Number(serverUrl.port),
    publicUrl: serverUrl,
    setupToken,
  });
  try {
    process.env[secretKeyVariable] = instance.secretKey;
    process.env[databaseUrlVariable] = instance.databaseUrl;
    process.env[runVariable] = randomUUID();
  } catch (error) {
    await instance.stop().catch(() => {});
    throw error;
  }
  return instance.stop;
}
