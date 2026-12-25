import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { openedOrNull, type SecretKey, seal } from "../secret-box.ts";

const keptAfterReplacementMs = 60 * 60_000;

const WebhookSecret = z.object({
  secret: z.string(),
  endsAt: z.number().nullable(),
  pending: z.boolean().default(false),
});
const WebhookSecrets = z.array(
  z
    .string()
    .transform((secret) => ({ secret, endsAt: null, pending: false }))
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
  const waiting = secrets.find(({ pending }) => pending);
  if (waiting) return { secret: waiting.secret, sealed };
  const secret = randomBytes(32).toString("hex");
  const all = [{ secret, endsAt: null, pending: true }, ...secrets];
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
  const kept = secrets.map((entry, index) => {
    if (index < at) return entry;
    const end = entry.endsAt ?? now + keptAfterReplacementMs;
    return { ...entry, endsAt: index === at ? null : end, pending: false };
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
