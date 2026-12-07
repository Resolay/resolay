import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import type { PushKeys } from "../src/push/encryption.ts";

export type Browser = {
  keys: PushKeys;
  decrypt: (body: Buffer) => Buffer;
};

function hkdf(secret: Buffer, salt: Buffer, info: Buffer, length: number) {
  return Buffer.from(hkdfSync("sha256", secret, salt, info, length));
}

export function browserWith(privateKey: Buffer, auth: Buffer): Browser {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateKey);
  const own = ecdh.getPublicKey();
  return {
    keys: {
      p256dh: own.toString("base64url"),
      auth: auth.toString("base64url"),
    },
    decrypt(body) {
      const salt = body.subarray(0, 16);
      const idLength = body.readUInt8(20);
      const server = body.subarray(21, 21 + idLength);
      const record = body.subarray(21 + idLength);
      const inputKey = hkdf(
        ecdh.computeSecret(server),
        auth,
        Buffer.concat([Buffer.from("WebPush: info\0"), own, server]),
        32,
      );
      const decipher = createDecipheriv(
        "aes-128-gcm",
        hkdf(inputKey, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
        hkdf(inputKey, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
      );
      decipher.setAuthTag(record.subarray(-16));
      const padded = Buffer.concat([
        decipher.update(record.subarray(0, -16)),
        decipher.final(),
      ]);
      let end = padded.length - 1;
      while (end >= 0 && padded[end] === 0) end -= 1;
      if (padded[end] !== 2) throw new Error("Not the last record");
      return padded.subarray(0, end);
    },
  };
}

export function newBrowser(): Browser {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return browserWith(ecdh.getPrivateKey(), randomBytes(16));
}

export type VapidClaims = { aud: string; exp: number; sub: string };

export function verifiedVapidClaims(authorization: string): {
  publicKey: string;
  header: unknown;
  claims: VapidClaims;
} {
  const [, token = "", publicKey = ""] =
    /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/.exec(authorization) ?? [];
  const [header = "", claims = "", signature = ""] = token.split(".");
  const point = Buffer.from(publicKey, "base64url");
  const key = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
    format: "jwk",
  });
  const verified = verify(
    "sha256",
    Buffer.from(`${header}.${claims}`),
    { key, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
  if (!verified) throw new Error("The VAPID signature does not verify");
  const decoded = (part: string) =>
    JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  return { publicKey, header: decoded(header), claims: decoded(claims) };
}
