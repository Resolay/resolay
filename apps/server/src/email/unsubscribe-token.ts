import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { ActorId } from "@resolay/schema";
import type { SecretKey } from "../secret-box.ts";

const keyPurpose = "resolay email unsubscribe token";

function signatureOf(secretKey: SecretKey, userId: string): string {
  const key = Buffer.from(
    hkdfSync("sha256", secretKey, Buffer.alloc(0), keyPurpose, 32),
  );
  return createHmac("sha256", key).update(userId).digest("base64url");
}

export function emailUnsubscribeToken(
  secretKey: SecretKey,
  userId: ActorId,
): string {
  return `${userId}.${signatureOf(secretKey, userId)}`;
}

export function unsubscribingUser(
  secretKey: SecretKey,
  token: string,
): ActorId | null {
  const [userId = "", signature = "", ...rest] = token.split(".");
  const parsed = ActorId.safeParse(userId);
  if (!parsed.success || rest.length > 0) return null;
  const presented = Buffer.from(signature);
  const expected = Buffer.from(signatureOf(secretKey, parsed.data));
  return presented.length === expected.length &&
    timingSafeEqual(presented, expected)
    ? parsed.data
    : null;
}
