import { describe, expect, test } from "vitest";
import { encryptPayload } from "../src/push/encryption.ts";
import {
  newVapidKeys,
  openVapidKeys,
  vapidAuthorization,
} from "../src/push/vapid.ts";
import { parseSecretKey, type SecretKey } from "../src/secret-box.ts";
import { publicUrl, secretKey } from "./client.ts";
import {
  browserWith,
  newBrowser,
  verifiedVapidClaims,
} from "./push-browser.ts";

const rfc8291AppendixA = {
  plaintext: "When I grow up, I want to be a watermelon",
  serverPrivateKey: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  browserPublicKey:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  browserPrivateKey: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

const bytes = (base64url: string) => Buffer.from(base64url, "base64url");

describe("payload encryption", () => {
  test("reproduces the aes128gcm example of RFC 8291, Appendix A, byte for byte", () => {
    const vector = rfc8291AppendixA;
    const browser = browserWith(
      bytes(vector.browserPrivateKey),
      bytes(vector.authSecret),
    );
    expect(browser.keys.p256dh).toBe(vector.browserPublicKey);
    const body = encryptPayload(Buffer.from(vector.plaintext), browser.keys, {
      salt: bytes(vector.salt),
      ephemeralPrivateKey: bytes(vector.serverPrivateKey),
    });
    expect(body.toString("base64url")).toBe(vector.body);
    expect(browser.decrypt(body).toString("utf8")).toBe(vector.plaintext);
  });

  test("a payload decrypts only with the private key of the subscription it was encrypted for", () => {
    const browser = newBrowser();
    const plaintext = Buffer.from(JSON.stringify({ title: "ENG-1 Export" }));
    const body = encryptPayload(plaintext, browser.keys);
    expect(browser.decrypt(body)).toEqual(plaintext);
    expect(() => newBrowser().decrypt(body)).toThrow();
  });
});

describe("the VAPID header", () => {
  test("carries an ES256 JWT that verifies with the public key it names, for the endpoint's origin, expiring within 24 hours, with the public URL as subject", () => {
    const keys = openVapidKeys(secretKey, newVapidKeys(secretKey));
    if (!keys) throw new Error("The new key pair does not open");
    const now = new Date("2026-12-07T12:00:00Z");
    const { publicKey, header, claims } = verifiedVapidClaims(
      vapidAuthorization(
        keys,
        new URL("https://push.example.test/send/abc?x=1"),
        publicUrl,
        now,
      ),
    );
    expect(publicKey).toBe(keys.publicKey);
    expect(bytes(publicKey)).toHaveLength(65);
    expect(header).toEqual({ typ: "JWT", alg: "ES256" });
    expect(claims.aud).toBe("https://push.example.test");
    expect(claims.sub).toBe("https://resolay.test/");
    const nowSeconds = now.getTime() / 1000;
    expect(claims.exp).toBeGreaterThan(nowSeconds);
    expect(claims.exp).toBeLessThanOrEqual(nowSeconds + 24 * 60 * 60);
  });

  test("a sealed private key opens only under the secret key that sealed it", () => {
    const sealed = newVapidKeys(secretKey);
    const other = parseSecretKey(
      Buffer.alloc(32, 9).toString("base64"),
    ) as SecretKey;
    expect(openVapidKeys(secretKey, sealed)?.publicKey).toBe(sealed.publicKey);
    expect(openVapidKeys(other, sealed)).toBeNull();
  });
});
