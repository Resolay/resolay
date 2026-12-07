import {
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";
import { open, type SecretKey, seal } from "../secret-box.ts";

export type VapidKeys = { publicKey: string; privateKey: KeyObject };

export type SealedVapidKeys = { publicKey: string; privateKey: Buffer };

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
