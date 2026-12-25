import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { openedOrNull, type SecretKey, seal } from "../secret-box.ts";

const keptAfterReplacementMs = 60 * 60_000;

const WebhookSecret = z.object({
  secret: z.string(),
  endsAt: z.number().nullable(),
});
const WebhookSecrets = z.array(
  z
    .string()
    .transform((secret) => ({ secret, endsAt: null }))
    .or(WebhookSecret),
);
type WebhookSecret = z.infer<typeof WebhookSecret>;

function validSecrets(
  key: SecretKey,
  sealed: Buffer,
  now: number,
): WebhookSecret[] {
  const opened = openedOrNull(key, sealed) ?? "[]";
  return WebhookSecrets.parse(JSON.parse(opened)).filter(
    ({ endsAt }) => endsAt === null || endsAt > now,
  );
}

export function withPendingSecret(key: SecretKey, sealed: Buffer, now: number) {
  const secrets = validSecrets(key, sealed, now);
  const [newest, ...older] = secrets.filter(({ endsAt }) => endsAt === null);
  if (newest && older.length > 0) return { secret: newest.secret, sealed };
  const secret = randomBytes(32).toString("hex");
  const all = [{ secret, endsAt: null }, ...secrets];
  return { secret, sealed: seal(key, JSON.stringify(all)) };
}

export function withSecretInUse(
  key: SecretKey,
  sealed: Buffer,
  used: string,
  now: number,
): Buffer {
  const secrets = validSecrets(key, sealed, now);
  const at = secrets.findIndex(({ secret }) => secret === used);
  const kept = secrets.map(({ secret, endsAt }, index) => {
    if (index < at) return { secret, endsAt };
    const end = endsAt ?? now + keptAfterReplacementMs;
    return { secret, endsAt: index === at ? null : end };
  });
  return seal(key, JSON.stringify(kept));
}

export function isSigned(
  key: SecretKey,
  sealed: Buffer,
  body: Buffer,
  signature: string,
  now: number,
): boolean {
  const presented = Buffer.from(signature, "hex");
  return validSecrets(key, sealed, now).some(({ secret }) => {
    const expected = createHmac("sha256", secret).update(body).digest();
    return timingSafeEqual(expected, presented);
  });
}
