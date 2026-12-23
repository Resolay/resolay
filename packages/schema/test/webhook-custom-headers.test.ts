import { describe, expect, test } from "vitest";
import { SetAgentWebhook } from "../src/agents.ts";
import {
  CreateWebhook,
  UpdateWebhook,
  WebhookCustomHeadersInput,
  WebhookSubscription,
} from "../src/webhooks.ts";

const url = "https://hooks.example.test/";
const value = "header-value-for-schema-tests";

const requests = [
  ["CreateWebhook", CreateWebhook],
  ["UpdateWebhook", UpdateWebhook],
  ["SetAgentWebhook", SetAgentWebhook],
] as const;

const named = (name: string) => [{ name, value }];
const valued = (text: string) => [{ name: "X-Test", value: text }];
const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ name: `X-${index}`, value }));

const refused: [string, unknown][] = [
  ...[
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
    "Proxy-Authorization",
    "resolay-event-type",
    "WEBHOOK-ID",
  ].map((name): [string, unknown] => [`the reserved ${name}`, named(name)]),
  ["an empty name", named("")],
  ["a space in a name", named("X Test")],
  ["a colon in a name", named("X-Test:")],
  ["a line break in a name", named("X-Test\n")],
  ["a non-ASCII name", named("X-Tést")],
  ["a name of 129 characters", named("x".repeat(129))],
  ["an empty value", valued("")],
  ["a CR in a value", valued(`${value}\r`)],
  ["an LF in a value", valued(`${value}\nX-Other: 1`)],
  ["a tab in a value", valued(`${value}\t${value}`)],
  ["a space before a value", valued(` ${value}`)],
  ["a space after a value", valued(`${value} `)],
  ["a non-ASCII value", valued(`${value}é`)],
  ["a value of 4,097 characters", valued(value.padEnd(4097, "x"))],
  ["names that differ only by case", [...named("X-Test"), ...named("x-test")]],
  ["21 headers", numbered(21)],
];

test.each(refused)(
  "%s is refused without repeating the value",
  (_case, headers) => {
    const { error } = WebhookCustomHeadersInput.safeParse(headers);
    expect(error?.issues).not.toHaveLength(0);
    expect(JSON.stringify(error?.issues)).not.toContain(value);
  },
);

test("the limits, Authorization, Cookie and names that only resemble reserved ones are accepted", () => {
  const headers = [
    ...named("Authorization"),
    ...named("Cookie"),
    ...named("Proxy"),
    ...named("X-Webhook-Id"),
    ...named("!#$%&'*+-.^_`|~09AZaz"),
    ...named("x".repeat(128)),
    { name: "X-Long", value: value.padEnd(4096, "x") },
    { name: "X-Inner", value: `a "quoted" \\ ~ value` },
    ...numbered(12),
  ];
  expect(headers).toHaveLength(20);
  expect(WebhookCustomHeadersInput.parse(headers)).toEqual(headers);
});

describe.each(requests)("customHeaders in %s", (_label, schema) => {
  test("a reserved name is refused", () => {
    const { error } = schema.safeParse({ url, customHeaders: named("Host") });
    expect(error?.issues[0]?.path).toEqual(["customHeaders", 0, "name"]);
  });

  test("a request without customHeaders differs from one with an empty list", () => {
    expect(schema.parse({ url })).not.toHaveProperty("customHeaders");
    expect(schema.parse({ url, customHeaders: [] })).toMatchObject({
      customHeaders: [],
    });
  });
});

test("a subscription keeps only the name of each custom header", () => {
  const parsed = WebhookSubscription.parse({
    id: "01a29ad3-fcd0-7f0f-b403-c9c245369e9a",
    ownerId: "01a29ad3-fcd0-7f0f-b403-c9c245369e9b",
    url,
    description: "",
    filter: { types: [], projectIds: [], involvesOwner: false },
    disabledReason: null,
    createdAt: "2026-12-21T00:00:00.000Z",
    customHeaders: [{ name: "Authorization", value, sealedValue: value }],
  });
  expect(parsed.customHeaders).toEqual([{ name: "Authorization" }]);
});
