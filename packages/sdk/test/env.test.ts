import { describe, expect, test } from "vitest";
import { clientOptionsFromEnv, EnvironmentError } from "../src/index.ts";

const url = "https://resolay.example.test";
const clientId = "4f1c9a2be07d4c85a3e6b9d20f7c1a58";
const clientSecret = "rss_8hT3kQ9mV2xC7bN4pL6wR1zY5dF0gJ";

describe("clientOptionsFromEnv", () => {
  test("RESOLAY_TOKEN makes a personal-token client", () => {
    expect(
      clientOptionsFromEnv({ RESOLAY_URL: url, RESOLAY_TOKEN: "rsp_secret" }),
    ).toEqual({ baseUrl: url, token: "rsp_secret" });
  });

  test("RESOLAY_CLIENT_ID and RESOLAY_CLIENT_SECRET make a client-credentials client", () => {
    expect(
      clientOptionsFromEnv({
        RESOLAY_URL: url,
        RESOLAY_TOKEN: "",
        RESOLAY_CLIENT_ID: clientId,
        RESOLAY_CLIENT_SECRET: clientSecret,
      }),
    ).toEqual({ baseUrl: url, clientId, clientSecret });
  });

  test.each([
    [
      "a token and a client pair",
      {
        RESOLAY_URL: url,
        RESOLAY_TOKEN: "rsp_secret",
        RESOLAY_CLIENT_ID: clientId,
        RESOLAY_CLIENT_SECRET: clientSecret,
      },
      "Set RESOLAY_TOKEN for a person, or RESOLAY_CLIENT_ID and RESOLAY_CLIENT_SECRET for an agent, not both.",
    ],
    [
      "a token and a client ID",
      {
        RESOLAY_URL: url,
        RESOLAY_TOKEN: "rsp_secret",
        RESOLAY_CLIENT_ID: clientId,
      },
      "Set RESOLAY_TOKEN for a person, or RESOLAY_CLIENT_ID and RESOLAY_CLIENT_SECRET for an agent, not both.",
    ],
    [
      "no credential",
      { RESOLAY_URL: url },
      "Set RESOLAY_TOKEN for a person, or RESOLAY_CLIENT_ID and RESOLAY_CLIENT_SECRET for an agent.",
    ],
    [
      "a client ID alone",
      { RESOLAY_URL: url, RESOLAY_CLIENT_ID: clientId },
      "Set RESOLAY_CLIENT_SECRET with RESOLAY_CLIENT_ID.",
    ],
    [
      "a client secret alone",
      { RESOLAY_URL: url, RESOLAY_CLIENT_SECRET: clientSecret },
      "Set RESOLAY_CLIENT_ID with RESOLAY_CLIENT_SECRET.",
    ],
    ["no URL", { RESOLAY_TOKEN: "rsp_secret" }, "Set RESOLAY_URL."],
    [
      "nothing",
      {},
      "Set RESOLAY_URL. Set RESOLAY_TOKEN for a person, or RESOLAY_CLIENT_ID and RESOLAY_CLIENT_SECRET for an agent.",
    ],
  ])("%s is an EnvironmentError that names what to set", (_, env, message) => {
    expect(() => clientOptionsFromEnv(env)).toThrow(
      new EnvironmentError(message),
    );
  });
});

describe("RESOLAY_HEADERS", () => {
  const withHeaders = (list: string | undefined) =>
    clientOptionsFromEnv({
      RESOLAY_URL: url,
      RESOLAY_TOKEN: "rsp_secret",
      RESOLAY_HEADERS: list,
    });

  test("name=value pairs separated by commas become the client's extra headers, trimmed and percent-decoded", () => {
    expect(
      withHeaders(
        " CF-Access-Client-Id = id.access , CF-Access-Client-Secret=a%2Cb%3Dc%20d ",
      ),
    ).toEqual({
      baseUrl: url,
      token: "rsp_secret",
      headers: {
        "CF-Access-Client-Id": "id.access",
        "CF-Access-Client-Secret": "a,b=c d",
      },
    });
  });

  test.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", "  "],
  ])("%s means no extra headers", (_, list) => {
    expect(withHeaders(list)).toEqual({ baseUrl: url, token: "rsp_secret" });
  });

  const secret = "s3cr3t-proxy-value";

  test.each([
    [
      "an entry without =",
      `X-Ok=1,${secret}`,
      "Write RESOLAY_HEADERS entry 2 as name=value.",
    ],
    [
      "an empty entry",
      `X-Ok=${secret},,X-Other=2`,
      "Write RESOLAY_HEADERS entry 2 as name=value.",
    ],
    [
      "an empty name",
      ` =${secret}`,
      "Give RESOLAY_HEADERS entry 1 a valid header name.",
    ],
    [
      "a name that is not a header token",
      `CF-Access-Client-Secret: ${secret}=x`,
      "Give RESOLAY_HEADERS entry 1 a valid header name.",
    ],
    [
      "a value with bad percent-encoding",
      `X-Ok=1,CF-Access-Client-Secret=${secret}%zz`,
      "Fix the percent-encoding of the value of CF-Access-Client-Secret in RESOLAY_HEADERS entry 2.",
    ],
    [
      "a value that decodes to a line break",
      `CF-Access-Client-Secret=${secret}%0D%0AX-Injected: 1`,
      "The value of CF-Access-Client-Secret in RESOLAY_HEADERS entry 1 is not a valid header value.",
    ],
    [
      "a value outside Latin-1",
      `CF-Access-Client-Secret=${secret}%E2%9C%93`,
      "The value of CF-Access-Client-Secret in RESOLAY_HEADERS entry 1 is not a valid header value.",
    ],
  ])(
    "%s is an EnvironmentError that names the entry and never shows a value",
    (_, list, message) => {
      expect(() => withHeaders(list)).toThrow(new EnvironmentError(message));
      expect(message).not.toContain(secret);
    },
  );
});
