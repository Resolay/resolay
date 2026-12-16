import { createPublicKey } from "node:crypto";
import { Instance } from "@resolay/schema";
import { describe, expect, test, vi } from "vitest";
import { runAdmin } from "../src/cli/admin.ts";
import type { Config } from "../src/config.ts";
import { database } from "../src/db/client.ts";
import { parseTrustedProxies } from "../src/http/client-address.ts";
import { preparePushKeys } from "../src/push/vapid.ts";
import { open, parseSecretKey, type SecretKey } from "../src/secret-box.ts";
import {
  appFor,
  loopbackAllowed,
  publicUrl,
  secretKey,
  send,
} from "./client.ts";
import { createDatabase, type TestDatabase } from "./database.ts";
import {
  deviceOf,
  instanceKey,
  pushPerson,
  pushWorkspace,
  register,
  registration,
  rowCount,
  subscribe,
} from "./push-fixtures.ts";
import { refused } from "./task-fixtures.ts";

const otherSecretKey = parseSecretKey(
  Buffer.alloc(32, 9).toString("base64"),
) as SecretKey;

async function reportedKey(testDatabase: TestDatabase): Promise<string | null> {
  const sent = await send(appFor(testDatabase), "GET", "/api/v1/instance");
  return Instance.parse(sent.body).vapidPublicKey;
}

async function storedKeys(testDatabase: TestDatabase) {
  const { rows } = await testDatabase.pool.query<{
    public_key: string;
    private_key: Buffer;
  }>("SELECT public_key, private_key FROM push_vapid");
  return rows;
}

async function startWritingStderr(
  testDatabase: TestDatabase,
  key: SecretKey,
): Promise<string> {
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await preparePushKeys(database(testDatabase.pool), key);
    return write.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    write.mockRestore();
  }
}

async function runRotateCommand(testDatabase: TestDatabase): Promise<string> {
  const config: Config = {
    databaseUrl: testDatabase.url,
    publicUrl,
    secretKey,
    role: "all",
    egressAllow: loopbackAllowed,
    setupToken: null,
    trustedProxies: parseTrustedProxies(undefined),
    migrateOnStart: false,
    breakGlass: false,
    databaseConnectRetry: { attempts: 1, waitSeconds: 0 },
    email: null,
    port: 0,
  };
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await runAdmin(config, ["rotate-vapid-key"]);
    return write.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    write.mockRestore();
  }
}

describe("VAPID keys", () => {
  test("the first start creates a key pair that the instance reports, and a restart keeps it", async () => {
    const testDatabase = await createDatabase();
    expect(await reportedKey(testDatabase)).toBeNull();
    expect(await startWritingStderr(testDatabase, secretKey)).toBe("");
    const first = await reportedKey(testDatabase);
    const point = Buffer.from(first ?? "", "base64url");
    expect(point).toHaveLength(65);
    expect(point[0]).toBe(4);
    expect(await startWritingStderr(testDatabase, secretKey)).toBe("");
    expect(await reportedKey(testDatabase)).toBe(first);
    expect(await storedKeys(testDatabase)).toHaveLength(1);
  });

  test("the private key is stored sealed under RESOLAY_SECRET_KEY, and belongs to the public key", async () => {
    const testDatabase = await createDatabase();
    await preparePushKeys(database(testDatabase.pool), secretKey);
    const [stored] = await storedKeys(testDatabase);
    if (!stored) throw new Error("No key pair was stored");
    const jwk = JSON.parse(open(secretKey, stored.private_key)) as {
      d: string;
    };
    expect(stored.private_key.toString("latin1")).not.toContain(jwk.d);
    const publicJwk = createPublicKey({ key: jwk, format: "jwk" }).export({
      format: "jwk",
    });
    expect(
      Buffer.concat([
        Buffer.of(4),
        Buffer.from(publicJwk.x ?? "", "base64url"),
        Buffer.from(publicJwk.y ?? "", "base64url"),
      ]).toString("base64url"),
    ).toBe(stored.public_key);
  });

  test("a key pair sealed under another RESOLAY_SECRET_KEY turns push off: the start logs it, the instance reports no key, and registration is refused until the rotate command", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    await workspace.pool.query("DELETE FROM push_vapid");
    await preparePushKeys(database(workspace.pool), otherSecretKey);
    const logged = await startWritingStderr(workspace, secretKey);
    expect(logged).toContain("Push notifications are off");
    expect(logged).toContain("resolay-server admin rotate-vapid-key");
    expect(await reportedKey(workspace)).toBeNull();
    const [stored] = await storedKeys(workspace);
    refused(
      await register(
        workspace,
        ada.credentials,
        registration(
          deviceOf(workspace.pushService, "laptop"),
          stored?.public_key ?? "",
        ),
      ),
      "vapid-key-changed",
    );
    await runRotateCommand(workspace);
    await subscribe(
      workspace,
      ada.credentials,
      deviceOf(workspace.pushService, "laptop"),
    );
  });

  test("rotate-vapid-key replaces the key pair, deletes every push subscription, and says how many", async () => {
    const workspace = await pushWorkspace();
    const ada = await pushPerson(workspace, "ada");
    const bob = await pushPerson(workspace, "bob");
    const before = await instanceKey(workspace);
    for (const [someone, device] of [
      [ada, "laptop"],
      [bob, "phone"],
    ] as const) {
      await subscribe(
        workspace,
        someone.credentials,
        deviceOf(workspace.pushService, device),
      );
    }
    const output = await runRotateCommand(workspace);
    expect(output).toContain(
      "Replaced the VAPID key pair and deleted 2 push subscriptions.",
    );
    expect(await instanceKey(workspace)).not.toBe(before);
    expect(await rowCount(workspace, "push_subscription")).toBe(0);
  });
});
