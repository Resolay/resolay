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
