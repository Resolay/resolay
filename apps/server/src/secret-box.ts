import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";

export type SecretKey = Buffer & { readonly __brand: "SecretKey" };

const keyLength = 32;
const ivLength = 12;
const tagLength = 16;
const minSealedLength = ivLength + tagLength;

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

export function isSecretAuthenticationFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === "Unsupported state or unable to authenticate data"
  );
}

export function openedOrNull(key: SecretKey, sealed: Buffer): string | null {
  if (sealed.length < minSealedLength) return null;
  try {
    return open(key, sealed);
  } catch (error) {
    if (isSecretAuthenticationFailure(error)) return null;
    throw error;
  }
}

export function keyedHash(
  key: SecretKey,
  purpose: string,
  data: string,
): Buffer {
  const purposeKey = Buffer.from(
    hkdfSync("sha256", key, Buffer.alloc(0), purpose, keyLength),
  );
  return createHmac("sha256", purposeKey).update(data).digest();
}
