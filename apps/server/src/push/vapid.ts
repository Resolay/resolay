import {
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";
import { sql } from "drizzle-orm";
import type { Database, Queryable } from "../db/client.ts";
import { pushSubscription, pushVapid } from "../db/schema.ts";
import { open, type SecretKey, seal } from "../secret-box.ts";

export type VapidKeys = { publicKey: string; privateKey: KeyObject };

type SealedVapidKeys = { publicKey: string; privateKey: Buffer };

const tokenLifetimeSeconds = 12 * 60 * 60;

export function newVapidKeys(secretKey: SecretKey): SealedVapidKeys {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const point = Buffer.concat([
    Buffer.of(4),
    Buffer.from(jwk.x ?? "", "base64url"),
    Buffer.from(jwk.y ?? "", "base64url"),
  ]);
  return {
    publicKey: point.toString("base64url"),
    privateKey: seal(secretKey, JSON.stringify(jwk)),
  };
}

export function openVapidKeys(
  secretKey: SecretKey,
  sealed: SealedVapidKeys,
): VapidKeys | null {
  try {
    return {
      publicKey: sealed.publicKey,
      privateKey: createPrivateKey({
        key: JSON.parse(open(secretKey, sealed.privateKey)),
        format: "jwk",
      }),
    };
  } catch {
    return null;
  }
}

export const rotateVapidKeyCommand = "resolay-server admin rotate-vapid-key";

export async function readVapidKeys(
  db: Queryable,
  secretKey: SecretKey,
  lock?: "share",
): Promise<VapidKeys | null> {
  const query = db.select().from(pushVapid);
  const [row] = lock ? await query.for(lock) : await query;
  return row ? openVapidKeys(secretKey, row) : null;
}

export async function preparePushKeys(
  db: Database,
  secretKey: SecretKey,
): Promise<void> {
  const [stored] = await db.select({ id: pushVapid.id }).from(pushVapid);
  if (!stored) {
    await db
      .insert(pushVapid)
      .values(newVapidKeys(secretKey))
      .onConflictDoNothing();
  }
  if (!(await readVapidKeys(db, secretKey))) {
    process.stderr.write(
      `Push notifications are off: the stored VAPID private key does not open with RESOLAY_SECRET_KEY. Run ${rotateVapidKeyCommand} to replace it.\n`,
    );
  }
}

export async function rotateVapidKeys(
  db: Database,
  secretKey: SecretKey,
): Promise<{ deletedSubscriptions: number }> {
  return db.transaction(async (tx) => {
    const replacement = newVapidKeys(secretKey);
    await tx
      .insert(pushVapid)
      .values(replacement)
      .onConflictDoUpdate({
        target: pushVapid.id,
        set: { ...replacement, createdAt: sql`now()` },
      });
    const deleted = await tx
      .delete(pushSubscription)
      .returning({ id: pushSubscription.id });
    return { deletedSubscriptions: deleted.length };
  });
}

function base64urlJson(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function vapidAuthorization(
  keys: VapidKeys,
  endpoint: URL,
  subject: URL,
  now: Date,
): string {
  const signed = `${base64urlJson({ typ: "JWT", alg: "ES256" })}.${base64urlJson(
    {
      aud: endpoint.origin,
      exp: Math.floor(now.getTime() / 1000) + tokenLifetimeSeconds,
      sub: subject.href,
    },
  )}`;
  const signature = sign("sha256", Buffer.from(signed), {
    key: keys.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signed}.${signature.toString("base64url")}, k=${keys.publicKey}`;
}
