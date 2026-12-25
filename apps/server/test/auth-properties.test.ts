import { Scope, scopesHeldBy } from "@resolay/schema";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { grantScopes } from "../src/auth/scopes.ts";
import { base62, base62Length } from "../src/auth/secrets.ts";
import {
  accessTokenPrefix,
  displayPrefix,
  newTokenSecret,
  parseTokenSecret,
  personalTokenPrefix,
  type TokenFamily,
} from "../src/auth/tokens.ts";
import { decodeCursor, pageOf } from "../src/http/pagination.ts";

const scope = fc.constantFrom(...Scope.options);

const prefixOf: Record<TokenFamily, string> = {
  personal: personalTokenPrefix,
  access: accessTokenPrefix,
};
const tokenFamily = fc.constantFrom<TokenFamily>("personal", "access");
const secretBody = new RegExp(`^[0-9A-Za-z]{${base62Length}}$`);

function isSecret(value: string): boolean {
  return Object.values(prefixOf).some(
    (prefix) =>
      value.startsWith(prefix) && secretBody.test(value.slice(prefix.length)),
  );
}

describe("scope grants", () => {
  test("a grant succeeds exactly when every requested scope is held, and never exceeds the held set", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(scope),
        fc.array(scope, { minLength: 1 }),
        (held, requested) => {
          const heldSet = new Set(held);
          const grant = grantScopes(heldSet, requested);
          const allHeld = requested.every((s) => heldSet.has(s));
          expect(grant.granted).toBe(allHeld);
          if (grant.granted) {
            expect(new Set(grant.scopes)).toEqual(new Set(requested));
            expect(grant.scopes.every((s) => heldSet.has(s))).toBe(true);
          } else {
            expect(grant.missing.length).toBeGreaterThan(0);
            expect(grant.missing.some((s) => heldSet.has(s))).toBe(false);
          }
        },
      ),
    );
  });

  test("members hold webhooks:manage but never admin, and agents never hold admin or webhooks:manage", () => {
    expect(scopesHeldBy("member").has("admin")).toBe(false);
    expect(scopesHeldBy("member").has("webhooks:manage")).toBe(true);
    expect(scopesHeldBy("agent").has("admin")).toBe(false);
    expect(scopesHeldBy("agent").has("webhooks:manage")).toBe(false);
    expect(new Set(scopesHeldBy("admin"))).toEqual(new Set(Scope.options));
  });
});

describe("token secrets", () => {
  test("every 32-byte value encodes to 43 base62 characters, and distinct values stay distinct", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        (a, b) => {
          expect(base62(a)).toMatch(
            new RegExp(`^[0-9A-Za-z]{${base62Length}}$`),
          );
          if (Buffer.compare(a, b) !== 0) {
            expect(base62(a)).not.toBe(base62(b));
          }
        },
      ),
    );
  });

  test("generated secrets parse back to their family, and their display prefix is the family's prefix plus 8 characters", () => {
    fc.assert(
      fc.property(tokenFamily, (family) => {
        const secret = newTokenSecret(family);
        expect(parseTokenSecret(secret)).toEqual({ family, secret });
        const shown = displayPrefix({ family, secret });
        expect(shown.startsWith(prefixOf[family])).toBe(true);
        expect(shown.slice(prefixOf[family].length)).toMatch(
          /^[0-9A-Za-z]{8}$/,
        );
      }),
      { numRuns: 200 },
    );
  });

  test("strings that are not secrets do not parse", () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        fc.pre(!isSecret(value));
        expect(parseTokenSecret(value)).toBeNull();
      }),
    );
  });

  test("a valid secret body behind any prefix other than a token family's does not parse", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{1,4}_([a-z]{1,4}_)?$/),
        tokenFamily,
        (prefix, family) => {
          fc.pre(!Object.values(prefixOf).includes(prefix));
          const body = newTokenSecret(family).slice(prefixOf[family].length);
          expect(parseTokenSecret(`${prefix}${body}`)).toBeNull();
        },
      ),
    );
  });
});

describe("keyset pages", () => {
  test("following nextCursor visits every row exactly once, in order", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.uuid(), { maxLength: 60 }),
        fc.integer({ min: 1, max: 20 }),
        (ids, limit) => {
          const rows = [...ids].sort().map((id) => ({ id }));
          const seen: string[] = [];
          let after: string | null = null;
          for (;;) {
            const remaining = rows.filter(
              (row) => after === null || row.id > after,
            );
            const page = pageOf(
              remaining.slice(0, limit + 1),
              limit,
              (row) => row.id,
            );
            seen.push(...page.data);
            if (page.nextCursor === null) break;
            const start = decodeCursor(page.nextCursor);
            if (!start.valid) throw new Error("own cursor must decode");
            after = start.after;
          }
          expect(seen).toEqual(rows.map((row) => row.id));
        },
      ),
    );
  });
});
