import {
  createCipheriv,
  createECDH,
  ECDH,
  hkdfSync,
  randomBytes,
} from "node:crypto";

export type PushKeys = { p256dh: string; auth: string };

export type EncryptionSeed = { salt: Buffer; ephemeralPrivateKey: Buffer };

const curve = "prime256v1";
const recordSize = 4096;
const lastRecordDelimiter = Buffer.of(2);

function newSeed(): EncryptionSeed {
  const ephemeral = createECDH(curve);
  ephemeral.generateKeys();
  return {
    salt: randomBytes(16),
    ephemeralPrivateKey: ephemeral.getPrivateKey(),
  };
}

function hkdf(
  secret: Buffer,
  salt: Buffer,
  info: Buffer,
  length: number,
): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, salt, info, length));
}

function label(text: string): Buffer {
  return Buffer.from(`${text}\0`, "latin1");
}

export function isUncompressedP256Point(bytes: Buffer): boolean {
  if (bytes.length !== 65 || bytes[0] !== 4) return false;
  try {
    ECDH.convertKey(bytes, curve);
    return true;
  } catch {
    return false;
  }
}

export function encryptPayload(
  plaintext: Uint8Array,
  keys: PushKeys,
  { salt, ephemeralPrivateKey }: EncryptionSeed = newSeed(),
): Buffer {
  const userAgentPublic = Buffer.from(keys.p256dh, "base64url");
  const server = createECDH(curve);
  server.setPrivateKey(ephemeralPrivateKey);
  const serverPublic = server.getPublicKey();
  const inputKey = hkdf(
    server.computeSecret(userAgentPublic),
    Buffer.from(keys.auth, "base64url"),
    Buffer.concat([label("WebPush: info"), userAgentPublic, serverPublic]),
    32,
  );
  const contentKey = hkdf(
    inputKey,
    salt,
    label("Content-Encoding: aes128gcm"),
    16,
  );
  const nonce = hkdf(inputKey, salt, label("Content-Encoding: nonce"), 12);
  const cipher = createCipheriv("aes-128-gcm", contentKey, nonce);
  const record = Buffer.concat([
    cipher.update(plaintext),
    cipher.update(lastRecordDelimiter),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header.writeUInt8(serverPublic.length, 20);
  return Buffer.concat([header, serverPublic, record]);
}
