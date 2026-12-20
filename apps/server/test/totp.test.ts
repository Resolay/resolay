import { expect, test } from "vitest";
import {
  base32Decode,
  base32Encode,
  confirmedStep,
  newRecoveryCodes,
  otpauthUri,
  recoveryCodeCount,
  type TotpSecret,
  totpCode,
  totpStepAt,
} from "../src/auth/totp.ts";

const rfc6238Secret = Buffer.from("12345678901234567890") as TotpSecret;

test("a repeated recovery code is drawn again until the batch contains ten distinct codes", () => {
  const distinct = Array.from(
    { length: recoveryCodeCount },
    (_, index) => `aaaaaaaaa${String.fromCharCode(97 + index)}`,
  );
  const draws = distinct.flatMap((code) => [code, code]).values();
  const codes = newRecoveryCodes(() => {
    const draw = draws.next();
    if (draw.done) throw new Error("Expected one draw per candidate");
    return draw.value;
  });
  expect(codes).toEqual(distinct);
});

test.each([
  [59, "287082"],
  [1111111109, "081804"],
  [1111111111, "050471"],
  [1234567890, "005924"],
  [2000000000, "279037"],
  [20000000000, "353130"],
])(
  "at Unix time %i the code is %s, the last six digits of the RFC 6238 SHA-1 test vector",
  (seconds, code) => {
    expect(totpCode(rfc6238Secret, totpStepAt(new Date(seconds * 1000)))).toBe(
      code,
    );
  },
);

test("in the first minute of Unix time no step before the first is tried: at step 0 every code is refused without an error, and at step 1 only its own code is accepted", () => {
  const stepZeroCode = totpCode(rfc6238Secret, 0);
  const stepOneCode = totpCode(rfc6238Secret, 1);
  expect(stepZeroCode).not.toBe(stepOneCode);
  expect(confirmedStep(rfc6238Secret, stepZeroCode, new Date(0))).toBeNull();
  const atStepOne = new Date(30_000);
  expect(confirmedStep(rfc6238Secret, stepZeroCode, atStepOne)).toBeNull();
  expect(confirmedStep(rfc6238Secret, stepOneCode, atStepOne)).toBe(1);
});

test.each([
  ["", ""],
  ["f", "MY"],
  ["fo", "MZXQ"],
  ["foo", "MZXW6"],
  ["foob", "MZXW6YQ"],
  ["fooba", "MZXW6YTB"],
  ["foobar", "MZXW6YTBOI"],
])(
  "base32 turns %j into the RFC 4648 test vector %j without padding, and back",
  (text, encoded) => {
    expect(base32Encode(Buffer.from(text))).toBe(encoded);
    expect(base32Decode(encoded).toString()).toBe(text);
  },
);

test("the otpauth URI names the issuer and the percent-encoded email, and leaves the algorithm, digits, and period to the authenticator's defaults", () => {
  expect(otpauthUri("o'brien+2fa@example.test", rfc6238Secret)).toBe(
    "otpauth://totp/Resolay:o'brien%2B2fa%40example.test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Resolay",
  );
});
