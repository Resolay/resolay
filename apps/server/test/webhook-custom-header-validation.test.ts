import { validateHeaderName, validateHeaderValue } from "node:http";
import {
  CreateWebhook,
  SetAgentWebhook,
  UpdateWebhook,
  WebhookWithSecret,
} from "@resolay/schema";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { type Sent, send } from "./client.ts";
import {
  createWebhook,
  fakeValue,
  type HeaderInput,
  headerOf,
  leaked,
  namesOf,
  patchWebhook,
  pingAndDispatch,
  putAgentWebhook,
  readWebhook,
  requestsAt,
  startRecordingReceiver,
} from "./custom-header-fixtures.ts";
import { addAgent, setUpWorkspace, type Workspace } from "./fixtures.ts";

const reservedNames = [
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "expect",
  "host",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
];
const reservedPrefixes = ["proxy-", "resolay-", "webhook-"];

function casings(name: string): string[] {
  const title = name.replace(
    /(^|-)([a-z])/g,
    (_, dash: string, letter: string) => `${dash}${letter.toUpperCase()}`,
  );
  const alternating = [...name]
    .map((char, index) => (index % 2 === 0 ? char : char.toUpperCase()))
    .join("");
  return [...new Set([name, name.toUpperCase(), title, alternating])];
}

function isReserved(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    reservedNames.includes(lower) ||
    reservedPrefixes.some((prefix) => lower.startsWith(prefix))
  );
}

type Refused = { label: string; customHeaders: unknown; canaries: string[] };

function refusedCases(): Refused[] {
  const cases: Refused[] = [];
  const header = (
    label: string,
    name: string,
    value = fakeValue(label),
    canary = value,
  ) => {
    cases.push({
      label,
      customHeaders: [{ name, value }],
      canaries: canary === "" ? [] : [canary],
    });
  };
  for (const reserved of reservedNames) {
    for (const name of casings(reserved)) header(`reserved ${name}`, name);
  }
  for (const prefix of reservedPrefixes) {
    for (const name of [
      ...casings(`${prefix}fake`),
      ...casings(prefix),
      ...casings(`${prefix}authorization`),
    ]) {
      header(`reserved prefix ${name}`, name);
    }
  }
  const characters = [
    ["CR", "\r"],
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["CRLF and a header", "\r\nX-Injected: 1"],
    ["NUL", "\0"],
    ["a Latin-1 letter", "é"],
    ["a non-ASCII symbol", "™"],
    ["a line separator", String.fromCharCode(0x2028)],
    ["DEL", "\x7f"],
  ] as const;
  for (const [label, character] of characters) {
    header(`a name with ${label} inside`, `X-Fake${character}Name`);
    header(`a name ending in ${label}`, `X-Fake${character}`);
    const inside = fakeValue(`value-inside-${label}`);
    header(
      `a value with ${label} inside`,
      "X-Fake",
      `${inside}${character}x`,
      inside,
    );
    const ending = fakeValue(`value-ending-${label}`);
    header(
      `a value ending in ${label}`,
      "X-Fake",
      `${ending}${character}`,
      ending,
    );
  }
  for (const name of [
    "X Fake",
    "X-Fake:",
    "X-Fake(1)",
    "X-Fake/1",
    "X-Fake@",
  ]) {
    header(`a name with a separator: ${name}`, name);
  }
  header("an empty name", "");
  header("a 129-character name", `X-${"a".repeat(127)}`);
  for (const [label, around] of [
    ["starting with a space", (value: string) => ` ${value}`],
    ["ending with a space", (value: string) => `${value} `],
    ["starting with a tab", (value: string) => `\t${value}`],
    ["ending with a tab", (value: string) => `${value}\t`],
    ["with spaces at both ends", (value: string) => `  ${value}  `],
  ] as const) {
    const canary = fakeValue(label);
    header(`a value ${label}`, "X-Fake", around(canary), canary);
  }
  header("a value of one space", "X-Fake", " ", "");
  header("an empty value", "X-Fake", "", "");
  const long = fakeValue("long");
  header("a 4097-character value", "X-Fake", long.padEnd(4097, "x"), long);
  const first = fakeValue("duplicate-first");
  const second = fakeValue("duplicate-second");
  cases.push({
    label: "names that differ only by case",
    customHeaders: [
      { name: "X-Fake-Duplicate", value: first },
      { name: "x-FAKE-duplicate", value: second },
    ],
    canaries: [first, second],
  });
  const many = Array.from({ length: 21 }, (_, index) =>
    fakeValue(`header-${index}`),
  );
  cases.push({
    label: "21 headers",
    customHeaders: many.map((value, index) => ({
      name: `X-Fake-${index}`,
      value,
    })),
    canaries: many,
  });
  const extra = fakeValue("unknown-key");
  const besideExtra = fakeValue("beside-unknown-key");
  cases.push({
    label: "an unknown key in a header object",
    customHeaders: [{ name: "X-Fake", value: besideExtra, secret: extra }],
    canaries: [extra, besideExtra],
  });
  const missingName = fakeValue("missing-name");
  cases.push({
    label: "a header without a name",
    customHeaders: [{ value: missingName }],
    canaries: [missingName],
  });
  cases.push({
    label: "a header without a value",
    customHeaders: [{ name: "X-Fake" }],
    canaries: [],
  });
  const unwrapped = fakeValue("not-a-list");
  cases.push({
    label: "a header object instead of a list",
    customHeaders: { name: "X-Fake", value: unwrapped },
    canaries: [unwrapped],
  });
  return cases;
}

function acceptedLimits(): HeaderInput[] {
  const headers: HeaderInput[] = [
    { name: `X-${"a".repeat(126)}`, value: fakeValue("long-name") },
    { name: "X-Fake-Long", value: fakeValue("long-value").padEnd(4096, "v") },
    {
      name: "X-Fake-Inner",
      value: `fake inner\tspace  and tab !"#$%&'()*+,-./:;<=>?@[\\]^_\`{|}~ ${fakeValue("inner")}`,
    },
    { name: "x!#$%&'*+-.^_`|~09AZaz", value: fakeValue("token-characters") },
    { name: "X-Webhook-Fake", value: fakeValue("not-a-prefix") },
    { name: "X-Resolay", value: fakeValue("not-a-prefix-2") },
    { name: "Proxy", value: fakeValue("no-hyphen") },
    { name: "Hosts", value: fakeValue("near-host") },
    { name: "Content-Typed", value: fakeValue("near-content-type") },
    { name: "Te-Fake", value: fakeValue("near-te") },
    { name: "Authorization", value: `Bearer ${fakeValue("bearer")}` },
    { name: "Cookie", value: `session=${fakeValue("cookie")}` },
    { name: "X", value: "1" },
  ];
  while (headers.length < 20) {
    headers.push({
      name: `X-Fake-Fill-${headers.length}`,
      value: fakeValue(`fill-${headers.length}`),
    });
  }
  return headers;
}

type Route = {
  label: string;
  prepare: (workspace: Workspace, url: string) => Promise<Target>;
};

type Target = {
  write: (customHeaders: unknown) => Promise<Sent>;
  unchanged: () => Promise<void>;
  acceptedStatus: number;
  hookId: () => Promise<string>;
};

const stored: HeaderInput[] = [
  { name: "X-Fake-Stored", value: "fake-stored-before-the-refusals" },
];

async function countSubscriptions(workspace: Workspace): Promise<number> {
  const listed = await send(workspace.app, "GET", "/api/v1/webhooks", {
    as: workspace.admin,
  });
  expect(listed.status, listed.text).toBe(200);
  return (listed.body as { data: unknown[] }).data.length;
}

const routes: Route[] = [
  {
    label: "POST /webhooks",
    prepare: async (workspace, url) => {
      let created: string | null = null;
      return {
        acceptedStatus: 201,
        write: async (customHeaders) => {
          const sent = await createWebhook(workspace, { url, customHeaders });
          if (sent.status === 201) {
            created = WebhookWithSecret.parse(sent.body).id;
          }
          return sent;
        },
        unchanged: async () => {
          expect(await countSubscriptions(workspace)).toBe(0);
        },
        hookId: async () => {
          if (!created) throw new Error("Nothing was created");
          return created;
        },
      };
    },
  },
  {
    label: "PATCH /webhooks/{id}",
    prepare: async (workspace, url) => {
      const sent = await createWebhook(workspace, {
        url,
        customHeaders: stored,
      });
      const { id } = WebhookWithSecret.parse(sent.body);
      return {
        acceptedStatus: 200,
        write: (customHeaders) =>
          patchWebhook(workspace, id, { url, customHeaders }),
        unchanged: async () => {
          expect(await readWebhook(workspace, id)).toMatchObject({
            url,
            customHeaders: namesOf(stored),
          });
        },
        hookId: async () => id,
      };
    },
  },
  {
    label: "PUT /agents/{id}/webhook on an existing webhook",
    prepare: async (workspace, url) => {
      const agent = await addAgent(workspace, "validated-agent");
      const sent = await putAgentWebhook(workspace, agent.id, {
        url,
        customHeaders: stored,
      });
      const { id } = WebhookWithSecret.parse(sent.body);
      return {
        acceptedStatus: 200,
        write: (customHeaders) =>
          putAgentWebhook(workspace, agent.id, { url, customHeaders }),
        unchanged: async () => {
          expect(await readWebhook(workspace, id)).toMatchObject({
            url,
            customHeaders: namesOf(stored),
          });
        },
        hookId: async () => id,
      };
    },
  },
  {
    label: "PUT /agents/{id}/webhook creating the webhook",
    prepare: async (workspace, url) => {
      const agent = await addAgent(workspace, "new-agent");
      let created: string | null = null;
      return {
        acceptedStatus: 201,
        write: async (customHeaders) => {
          const sent = await putAgentWebhook(workspace, agent.id, {
            url,
            customHeaders,
          });
          if (sent.status === 201) {
            created = WebhookWithSecret.parse(sent.body).id;
          }
          return sent;
        },
        unchanged: async () => {
          const read = await send(
            workspace.app,
            "GET",
            `/api/v1/agents/${agent.id}/webhook`,
            { as: workspace.admin },
          );
          expect(read.status).toBe(404);
        },
        hookId: async () => {
          if (!created) throw new Error("Nothing was created");
          return created;
        },
      };
    },
  },
];

describe("custom header validation on the write routes", () => {
  test.each(routes)(
    "$label refuses every invalid header list with a 400 that does not echo the value, and stores nothing",
    async (route) => {
      const workspace = await setUpWorkspace();
      const receiver = await startRecordingReceiver();
      const target = await route.prepare(workspace, receiver.url);
      const cases = refusedCases();
      expect(cases.length).toBeGreaterThan(100);
      const outcomes = [];
      for (const { label, customHeaders, canaries } of cases) {
        const sent = await target.write(customHeaders);
        outcomes.push({
          label,
          status: sent.status,
          type: (sent.body as { type?: string } | null)?.type,
          echoed: leaked(sent.text, canaries),
        });
      }
      expect(outcomes).toEqual(
        cases.map(({ label }) => ({
          label,
          status: 400,
          type: "urn:resolay:problem:validation",
          echoed: [],
        })),
      );
      await target.unchanged();
      expect(receiver.requestsStarted).toBe(0);
    },
  );

  test.each(routes)(
    "$label accepts a 128-character name, a 4096-character value, inner spaces and tabs, every token character, near misses of reserved names and 20 headers, and delivers each value exactly",
    async (route) => {
      const workspace = await setUpWorkspace();
      const receiver = await startRecordingReceiver();
      const target = await route.prepare(workspace, receiver.url);
      const headers = acceptedLimits();
      expect(headers).toHaveLength(20);
      const sent = await target.write(headers);
      expect(sent.status, sent.text).toBe(target.acceptedStatus);
      expect((sent.body as { customHeaders: unknown }).customHeaders).toEqual(
        namesOf(headers),
      );
      expect(
        leaked(
          sent.text,
          headers.map(({ value }) => value).filter((value) => value.length > 1),
        ),
      ).toEqual([]);
      await pingAndDispatch(workspace, await target.hookId());
      const [delivery] = requestsAt(receiver, 1);
      if (!delivery) throw new Error("The delivery did not arrive");
      expect(
        headers.map(({ name }) => ({ name, values: headerOf(delivery, name) })),
      ).toEqual(headers.map(({ name, value }) => ({ name, values: [value] })));
    },
  );
});

const tokenCharacters =
  "!#$%&'*+-.^_`|~0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const tokenCharacter = fc.constantFrom(...tokenCharacters);
const printable = fc
  .integer({ min: 0x21, max: 0x7e })
  .map((code) => String.fromCharCode(code));
const innerCharacter = fc.oneof(
  { weight: 8, arbitrary: printable },
  fc.constant(" "),
  fc.constant("\t"),
);
const forbiddenCharacter = fc.oneof(
  fc.constantFrom("\r", "\n", "\0", "\x7f", "\x1b", "\x0b", "\x0c"),
  fc
    .integer({ min: 0x80, max: 0x10ffff })
    .map((code) =>
      code >= 0xd800 && code <= 0xdfff ? "\u00e9" : String.fromCodePoint(code),
    ),
);
const reservedName = fc.oneof(
  fc.constantFrom(...reservedNames),
  fc
    .tuple(
      fc.constantFrom(...reservedPrefixes),
      fc.string({ unit: tokenCharacter, maxLength: 20 }),
    )
    .map(([prefix, rest]) => `${prefix}${rest}`),
);
const randomCase = (text: string) =>
  fc
    .array(fc.boolean(), { minLength: text.length, maxLength: text.length })
    .map((upper) =>
      [...text]
        .map((char, index) => (upper[index] ? char.toUpperCase() : char))
        .join(""),
    );
const validName = fc
  .string({ unit: tokenCharacter, minLength: 1, maxLength: 128 })
  .filter((name) => !isReserved(name));
const validValue = fc.oneof(
  printable,
  fc
    .tuple(
      printable,
      fc.string({ unit: innerCharacter, maxLength: 200 }),
      printable,
    )
    .map(([first, inner, last]) => `${first}${inner}${last}`),
);
const anyName = fc.oneof(
  validName,
  reservedName.chain(randomCase),
  fc.string({ unit: "binary", maxLength: 40 }),
  fc.string({ unit: fc.oneof(tokenCharacter, forbiddenCharacter) }),
);
const anyValue = fc.oneof(
  validValue,
  fc.string({ unit: "binary", maxLength: 60 }),
  fc.string({ unit: fc.oneof(innerCharacter, forbiddenCharacter) }),
  validValue.map((value) => ` ${value}`),
  validValue.map((value) => `${value}\t`),
);
const schemas = [
  ["CreateWebhook", CreateWebhook, { url: "https://hooks.example.test/" }],
  ["UpdateWebhook", UpdateWebhook, { url: "https://hooks.example.test/" }],
  ["SetAgentWebhook", SetAgentWebhook, { url: "https://hooks.example.test/" }],
] as const;

function parses(customHeaders: unknown): boolean[] {
  return schemas.map(
    ([, schema, rest]) => schema.safeParse({ ...rest, customHeaders }).success,
  );
}

function insertAt(text: string, index: number, insert: string): string {
  const at = index % (text.length + 1);
  return `${text.slice(0, at)}${insert}${text.slice(at)}`;
}

describe("the custom header schema, as properties", () => {
  test("every header the request schemas accept is one Node's HTTP client sends as given, with a name that is not reserved", () => {
    fc.assert(
      fc.property(anyName, anyValue, (name, value) => {
        const results = parses([{ name, value }]);
        expect(new Set(results).size).toBe(1);
        if (!results[0]) return;
        expect(() => validateHeaderName(name)).not.toThrow();
        expect(() => validateHeaderValue(name, value)).not.toThrow();
        expect(isReserved(name)).toBe(false);
        expect(name.length).toBeGreaterThanOrEqual(1);
        expect(name.length).toBeLessThanOrEqual(128);
        expect(value.length).toBeGreaterThanOrEqual(1);
        expect(value.length).toBeLessThanOrEqual(4096);
        expect(value).toMatch(/^[\t\x20-\x7e]+$/);
        expect(value).not.toMatch(/^[ \t]|[ \t]$/);
      }),
      { numRuns: 2000, seed: 20261221 },
    );
  });

  test("every token name that is not reserved, with any printable ASCII value whose ends are not space or tab, is accepted", () => {
    fc.assert(
      fc.property(validName, validValue, (name, value) => {
        expect(parses([{ name, value }])).toEqual([true, true, true]);
      }),
      { numRuns: 1000, seed: 20261221 },
    );
  });

  test("a CR, LF, NUL, control or non-ASCII character anywhere in a valid name or value is refused", () => {
    fc.assert(
      fc.property(
        validName,
        validValue,
        forbiddenCharacter,
        fc.nat(),
        fc.boolean(),
        (name, value, bad, index, inName) => {
          const header = inName
            ? { name: insertAt(name, index, bad), value }
            : { name, value: insertAt(value, index, bad) };
          expect(parses([header])).toEqual([false, false, false]);
        },
      ),
      { numRuns: 1000, seed: 20261221 },
    );
  });

  test("any casing of a reserved name or prefix is refused", () => {
    fc.assert(
      fc.property(reservedName.chain(randomCase), validValue, (name, value) => {
        expect(parses([{ name, value }])).toEqual([false, false, false]);
      }),
      { numRuns: 1000, seed: 20261221 },
    );
  });

  test("up to 20 headers with names that differ ignoring case are accepted, and a repeated name in any case or a 21st header is refused", () => {
    const distinct = fc.uniqueArray(fc.tuple(validName, validValue), {
      minLength: 1,
      maxLength: 25,
      selector: ([name]) => name.toLowerCase(),
    });
    fc.assert(
      fc.property(distinct, fc.nat(), (pairs, pick) => {
        const headers = pairs.map(([name, value]) => ({ name, value }));
        expect(parses(headers)).toEqual(Array(3).fill(headers.length <= 20));
        const repeated = headers[pick % headers.length];
        if (!repeated || headers.length >= 20) return;
        const swapped = [...repeated.name]
          .map((char) =>
            char === char.toLowerCase()
              ? char.toUpperCase()
              : char.toLowerCase(),
          )
          .join("");
        expect(
          parses([...headers, { name: swapped, value: repeated.value }]),
        ).toEqual([false, false, false]);
      }),
      { numRuns: 500, seed: 20261221 },
    );
  });

  test("no refusal message repeats the value", () => {
    fc.assert(
      fc.property(anyName, anyValue, (name, rawValue) => {
        const value = `fake-${rawValue}`;
        for (const [, schema, rest] of schemas) {
          const result = schema.safeParse({
            ...rest,
            customHeaders: [{ name, value }],
          });
          if (result.success) continue;
          const messages = result.error.issues
            .map((issue) => issue.message)
            .join("\n");
          expect(messages.includes(value)).toBe(false);
        }
      }),
      { numRuns: 1000, seed: 20261221 },
    );
  });
});
