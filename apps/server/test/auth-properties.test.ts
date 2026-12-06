import { Scope } from "@resolay/schema";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { grantScopes, scopesOfRole } from "../src/auth/scopes.ts";
import { base62, base62Length } from "../src/auth/secrets.ts";
import {
  displayPrefix,
  newPersonalTokenSecret,
  parsePersonalTokenSecret,
} from "../src/auth/tokens.ts";
import { decodeCursor, pageOf } from "../src/http/pagination.ts";

const scope = fc.constantFrom(...Scope.options);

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

  test("members never hold the admin or webhooks:manage scope", () => {
    expect(scopesOfRole("member").has("admin")).toBe(false);
    expect(scopesOfRole("member").has("webhooks:manage")).toBe(false);
    expect(new Set(scopesOfRole("admin"))).toEqual(new Set(Scope.options));
  });
});

describe("personal access token secrets", () => {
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

  test("generated secrets parse, and their display prefix is rsp_ plus 8 characters", () => {
    for (let i = 0; i < 200; i++) {
      const secret = newPersonalTokenSecret();
      expect(parsePersonalTokenSecret(secret)).toBe(secret);
      expect(displayPrefix(secret)).toMatch(/^rsp_[0-9A-Za-z]{8}$/);
    }
  });

  test("strings that are not secrets do not parse", () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        fc.pre(!/^rsp_[0-9A-Za-z]{43}$/.test(value));
        expect(parsePersonalTokenSecret(value)).toBeNull();
      }),
    );
  });

  test("a valid secret body behind any prefix other than rsp_ does not parse", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{1,4}_([a-z]{1,4}_)?$/),
        (prefix) => {
          fc.pre(prefix !== "rsp_");
          const body = newPersonalTokenSecret().slice("rsp_".length);
          expect(parsePersonalTokenSecret(`${prefix}${body}`)).toBeNull();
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
