import { describe, expect, test } from "vitest";
import { SetAgentWebhook } from "../src/agents.ts";
import {
  CreateWebhook,
  UpdateWebhook,
  WebhookSubscription,
  WebhookWithSecret,
} from "../src/webhooks.ts";

const url = "https://hooks.example.test/";
const value = "fake-header-value-for-schema-tests";

const requests = [
  { label: "CreateWebhook", schema: CreateWebhook, base: { url } },
  { label: "UpdateWebhook", schema: UpdateWebhook, base: { url } },
  { label: "SetAgentWebhook", schema: SetAgentWebhook, base: { url } },
] as const;

function parsedOn(customHeaders: unknown) {
  return requests.map(({ label, schema, base }) => {
    const result = schema.safeParse({ ...base, customHeaders });
    return {
      label,
      success: result.success,
      messages: result.success
        ? ""
        : result.error.issues.map((issue) => issue.message).join("\n"),
    };
  });
}

const reserved = [
  "connection",
  "Content-Encoding",
  "CONTENT-LENGTH",
  "Content-Type",
  "expect",
  "Host",
  "Keep-Alive",
  "TE",
  "Trailer",
  "transfer-encoding",
  "Upgrade",
  "User-Agent",
  "proxy-authorization",
  "Proxy-",
  "resolay-event-type",
  "Resolay-Fake",
  "webhook-signature",
  "WEBHOOK-ID",
];

const refusedHeaders: [string, unknown][] = [
  ...reserved.map((name): [string, unknown] => [
    `reserved ${name}`,
    [{ name, value }],
  ]),
  ["a CR in a value", [{ name: "X-Fake", value: `${value}\r` }]],
  ["an LF in a value", [{ name: "X-Fake", value: `${value}\nX-Other: 1` }]],
  ["a CRLF in a value", [{ name: "X-Fake", value: `${value}\r\nX: 1` }]],
  ["a NUL in a value", [{ name: "X-Fake", value: `${value}\0` }]],
  ["a non-ASCII value", [{ name: "X-Fake", value: `${value}é` }]],
  ["a CR in a name", [{ name: "X-Fake\r", value }]],
  ["an LF in a name", [{ name: "X-Fake\nX", value }]],
  ["a NUL in a name", [{ name: "X-Fake\0", value }]],
  ["a non-ASCII name", [{ name: "X-Fäke", value }]],
  ["a space in a name", [{ name: "X Fake", value }]],
  ["a colon in a name", [{ name: "X-Fake:", value }]],
  ["a leading space", [{ name: "X-Fake", value: ` ${value}` }]],
  ["a trailing space", [{ name: "X-Fake", value: `${value} ` }]],
  ["a leading tab", [{ name: "X-Fake", value: `\t${value}` }]],
  ["a trailing tab", [{ name: "X-Fake", value: `${value}\t` }]],
  ["an empty name", [{ name: "", value }]],
  ["an empty value", [{ name: "X-Fake", value: "" }]],
  ["a 129-character name", [{ name: `X-${"a".repeat(127)}`, value }]],
  [
    "a 4097-character value",
    [{ name: "X-Fake", value: value.padEnd(4097, "x") }],
  ],
  [
    "names that differ only by case",
    [
      { name: "X-Fake", value },
      { name: "x-fake", value: `${value}-2` },
    ],
  ],
  [
    "21 headers",
    Array.from({ length: 21 }, (_, index) => ({
      name: `X-Fake-${index}`,
      value,
    })),
  ],
  ["an unknown key", [{ name: "X-Fake", value, extra: value }]],
  ["a missing value", [{ name: "X-Fake" }]],
  ["a null list", null],
];

describe("custom headers in the request schemas", () => {
  test.each(refusedHeaders)(
    "%s is refused by CreateWebhook, UpdateWebhook and SetAgentWebhook without repeating the value",
    (_label, customHeaders) => {
      expect(parsedOn(customHeaders)).toEqual(
        requests.map(({ label }) => ({
          label,
          success: false,
          messages: expect.not.stringContaining(value),
        })),
      );
    },
  );

  test("the limits are accepted: a 128-character name, a 4096-character value, inner spaces and tabs, 20 headers, and names that only resemble reserved ones", () => {
    const headers = [
      { name: `X-${"a".repeat(126)}`, value },
      { name: "X-Long", value: value.padEnd(4096, "x") },
      { name: "X-Inner", value: `fake inner\tspace  "quoted" \\ ~` },
      { name: "!#$%&'*+-.^_`|~09AZaz", value },
      { name: "X-Webhook-Id", value },
      { name: "Proxy", value },
      { name: "Hosts", value },
      { name: "Authorization", value: `Bearer ${value}` },
      ...Array.from({ length: 12 }, (_, index) => ({
        name: `X-Fill-${index}`,
        value,
      })),
    ];
    expect(headers).toHaveLength(20);
    expect(parsedOn(headers)).toEqual(
      requests.map(({ label }) => ({ label, success: true, messages: "" })),
    );
    for (const { schema, base } of requests) {
      expect(schema.parse({ ...base, customHeaders: headers })).toMatchObject({
        customHeaders: headers,
      });
    }
  });

  test("UpdateWebhook refuses headers without the url they are for, names url in the refusal without repeating the value, and takes an empty list alone", () => {
    const alone = UpdateWebhook.safeParse({
      customHeaders: [{ name: "Authorization", value }],
    });
    expect(alone.success).toBe(false);
    expect(alone.error?.issues.map(({ path }) => path)).toEqual([["url"]]);
    expect(JSON.stringify(alone.error?.issues)).not.toContain(value);
    expect(
      UpdateWebhook.safeParse({
        description: "renamed",
        customHeaders: [{ name: "Authorization", value }],
      }).success,
    ).toBe(false);
    expect(
      UpdateWebhook.parse({
        url,
        customHeaders: [{ name: "Authorization", value }],
      }),
    ).toMatchObject({ url, customHeaders: [{ name: "Authorization", value }] });
    expect(UpdateWebhook.parse({ customHeaders: [] })).toEqual({
      customHeaders: [],
    });
  });

  test("CreateWebhook gives a request without customHeaders an empty list", () => {
    expect(CreateWebhook.parse({ url }).customHeaders).toEqual([]);
  });

  test("UpdateWebhook and SetAgentWebhook leave customHeaders out of a request without them, so the server can tell keeping from clearing", () => {
    expect(UpdateWebhook.parse({ url })).not.toHaveProperty("customHeaders");
    expect(UpdateWebhook.parse({ description: "x" })).not.toHaveProperty(
      "customHeaders",
    );
    expect(SetAgentWebhook.parse({ url })).not.toHaveProperty("customHeaders");
    expect(UpdateWebhook.parse({ customHeaders: [] }).customHeaders).toEqual(
      [],
    );
    expect(
      SetAgentWebhook.parse({ url, customHeaders: [] }).customHeaders,
    ).toEqual([]);
  });
});

describe("custom headers in the response schemas", () => {
  const subscription = {
    id: "01a29ad3-fcd0-7f0f-b403-c9c245369e9a",
    ownerId: "01a29ad3-fcd0-7f0f-b403-c9c245369e9b",
    url,
    description: "",
    filter: { types: [], projectIds: [], involvesOwner: false },
    disabledReason: null,
    createdAt: "2026-12-21T00:00:00.000Z",
  };

  test("a subscription without customHeaders does not parse", () => {
    expect(WebhookSubscription.safeParse(subscription).success).toBe(false);
  });

  test("a subscription keeps only the name of each custom header", () => {
    const parsed = WebhookSubscription.parse({
      ...subscription,
      customHeaders: [{ name: "Authorization", value, sealedValue: value }],
    });
    expect(parsed.customHeaders).toEqual([{ name: "Authorization" }]);
    expect(JSON.stringify(parsed)).not.toContain(value);
    const withSecret = WebhookWithSecret.parse({
      ...subscription,
      secret: "whsec_ZmFrZQ==",
      customHeaders: [{ name: "Authorization", value }],
    });
    expect(JSON.stringify(withSecret)).not.toContain(value);
  });
});
