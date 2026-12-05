import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export type SecretKey = Buffer & { readonly __brand: "SecretKey" };

const keyLength = 32;
const ivLength = 12;
const tagLength = 16;

export function parseSecretKey(base64: string): SecretKey | null {
  const key = Buffer.from(base64, "base64");
  return key.length === keyLength && key.toString("base64") === base64.trim()
    ? (key as SecretKey)
    : null;
}

export function seal(key: SecretKey, plaintext: string): Buffer {
  const iv = randomBytes(ivLength);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

export function open(key: SecretKey, sealed: Buffer): string {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    sealed.subarray(0, ivLength),
    { authTagLength: tagLength },
  );
  decipher.setAuthTag(sealed.subarray(ivLength, ivLength + tagLength));
  return Buffer.concat([
    decipher.update(sealed.subarray(ivLength + tagLength)),
    decipher.final(),
  ]).toString("utf8");
}
