import { ActorId } from "@resolay/schema";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  auditEntriesQueryOf,
  auditLogSearchOf,
  hasAuditLogFilter,
  metadataFieldsOf,
  outcomeLabels,
  outcomeOf,
} from "./audit-log.ts";

const adaId = "0190f6a0-0000-7000-8000-000000000001";
const coderId = "0190f6a0-0000-7000-8000-000000000003";
const graceId = "0190f6a0-0000-7000-8000-000000000002";
const providerId = "0190f6a0-0000-7000-8000-000000000101";

describe("the audit log search in the URL", () => {
  test.each<[string, Record<string, unknown>, object]>([
    [
      "each known type once, in the API's order, without unknown types",
      { type: "userUpdate,bogus,login,userUpdate" },
      { type: "login,userUpdate" },
    ],
    [
      "a UUID actor and real YYYY-MM-DD days as given",
      { actor: adaId, from: "2026-12-01", to: "2026-12-19" },
      { actor: adaId, from: "2026-12-01", to: "2026-12-19" },
    ],
    [
      "an uppercase actor UUID in lowercase",
      { actor: adaId.toUpperCase() },
      { actor: adaId },
    ],
    [
      "nothing for bad text values",
      { type: "Login", actor: "ada", from: "2026-02-30", to: "19/12/2026" },
      {},
    ],
    [
      "nothing for bad number values and a short day",
      { type: 1, actor: 2, from: 20261201, to: "2026-12-1" },
      {},
    ],
    ["Hide sign-ins for true", { hideSignIns: true }, { hideSignIns: true }],
    [
      'Hide sign-ins for "true"',
      { hideSignIns: "true" },
      { hideSignIns: true },
    ],
    ["no Hide sign-ins for false", { hideSignIns: false }, {}],
    ["no Hide sign-ins for yes", { hideSignIns: "yes" }, {}],
    [
      "nothing for cleared filters, so they leave the URL",
      { type: "", actor: "", from: "", to: "", hideSignIns: false },
      {},
    ],
    [
      "nothing for parameters given more than once",
      {
        type: ["login", "logout"],
        actor: [adaId, graceId],
        from: ["2026-12-01", "2026-12-02"],
        to: ["2026-12-01", "2026-12-02"],
        hideSignIns: [true, true],
      },
      {},
    ],
    ["no year 0000", { from: "0000-06-01", to: "0000-12-31" }, {}],
    [
      "the years 0001 and 9999",
      { from: "0001-01-01", to: "9999-12-31" },
      { from: "0001-01-01", to: "9999-12-31" },
    ],
    [
      "nothing for parameters the page has no control for",
      { limit: 200, cursor: adaId, ip: "127.0.0.1" },
      {},
    ],
  ])("keeps %s", (_, raw, search) => {
    expect(auditLogSearchOf(raw)).toEqual(search);
  });

  test("names every filter, undefined when dropped, so no raw URL value survives beside the validated search", () => {
    expect(
      auditLogSearchOf({
        type: "bogus",
        actor: "bad",
        from: "soon",
        to: "2026-13-01",
        hideSignIns: "no",
      }),
    ).toStrictEqual({
      type: undefined,
      actor: undefined,
      from: undefined,
      to: undefined,
      hideSignIns: undefined,
    });
  });

  test("leaves Hide sign-ins off for no, 0, and false, and the API query then asks for sign-ins too", () => {
    for (const off of ["no", "0", 0, "false", false]) {
      const search = auditLogSearchOf({ hideSignIns: off });
      expect(search.hideSignIns).toBeUndefined();
      expect(auditEntriesQueryOf(search)).toEqual({});
    }
  });

  test("a parameter that is not one of the five filters, such as utm_source, does not count as a filter", () => {
    const merged = { ...auditLogSearchOf({}), utm_source: "test" };
    expect(hasAuditLogFilter(merged)).toBe(false);
    expect(hasAuditLogFilter({ ...merged, to: "2026-12-19" })).toBe(true);
  });

  test("has a filter only when one is set", () => {
    expect(hasAuditLogFilter(auditLogSearchOf({ actor: "bad" }))).toBe(false);
    expect(hasAuditLogFilter({})).toBe(false);
    expect(hasAuditLogFilter(auditLogSearchOf({ type: "login" }))).toBe(true);
  });
});

describe("the audit entries query of a search", () => {
  function inTimeZone(zone: string) {
    vi.stubEnv("TZ", zone);
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("asks for every entry when no filter is set", () => {
    expect(auditEntriesQueryOf({})).toEqual({});
  });

  test("passes the types, the actor, and Hide sign-ins to the API", () => {
    expect(
      auditEntriesQueryOf({
        type: "login,userUpdate",
        actor: ActorId.parse(adaId),
        hideSignIns: true,
      }),
    ).toEqual({
      type: "login,userUpdate",
      actorId: adaId,
      hideSignIns: "true",
    });
  });

  test.each([
    [
      "Asia/Tokyo",
      { from: "2026-12-01", to: "2026-12-19" },
      {
        createdAfter: "2026-11-30T14:59:59.999999Z",
        createdBefore: "2026-12-19T15:00:00.000Z",
      },
    ],
    [
      "Asia/Tokyo",
      { to: "2026-12-31" },
      { createdBefore: "2026-12-31T15:00:00.000Z" },
    ],
    [
      "America/New_York",
      { from: "2026-03-08", to: "2026-03-08" },
      {
        createdAfter: "2026-03-08T04:59:59.999999Z",
        createdBefore: "2026-03-09T04:00:00.000Z",
      },
    ],
    [
      "America/New_York",
      { from: "2026-11-01", to: "2026-11-01" },
      {
        createdAfter: "2026-11-01T03:59:59.999999Z",
        createdBefore: "2026-11-02T05:00:00.000Z",
      },
    ],
    [
      "America/Santiago",
      { from: "2026-09-06", to: "2026-09-06" },
      {
        createdAfter: "2026-09-06T03:59:59.999999Z",
        createdBefore: "2026-09-07T03:00:00.000Z",
      },
    ],
    [
      "America/Santiago",
      { to: "2026-09-05" },
      { createdBefore: "2026-09-06T04:00:00.000Z" },
    ],
    [
      "America/St_Johns",
      { from: "2009-11-01", to: "2010-11-06" },
      {
        createdAfter: "2009-11-01T02:29:59.999999Z",
        createdBefore: "2010-11-07T02:30:00.000Z",
      },
    ],
    [
      "America/Toronto",
      { from: "1919-03-31" },
      { createdAfter: "1919-03-31T04:29:59.999999Z" },
    ],
    [
      "Pacific/Apia",
      { from: "2011-12-30", to: "2011-12-30" },
      {
        createdAfter: "2011-12-30T09:59:59.999999Z",
        createdBefore: "2011-12-30T10:00:00.000Z",
      },
    ],
    ["UTC", { from: "0001-01-01", to: "9999-12-31" }, {}],
    [
      "UTC",
      { from: "0001-01-02", to: "9999-12-30" },
      {
        createdAfter: "0001-01-01T23:59:59.999999Z",
        createdBefore: "9999-12-31T00:00:00.000Z",
      },
    ],
    ["Asia/Tokyo", { from: "0001-01-01" }, {}],
  ])("in %s, bounds %o", (zone, days, bounds) => {
    inTimeZone(zone);
    expect(auditLogSearchOf(days)).toMatchObject(days);
    expect(auditEntriesQueryOf(days)).toEqual(bounds);
  });

  test("different calendar filters keep different query identities when their bounds coincide", async () => {
    inTimeZone("Pacific/Apia");
    const { auditEntriesQuery } = await import("./api.ts");
    const first = { from: "2011-12-30" };
    const second = { from: "2011-12-31" };
    expect(auditEntriesQueryOf(first)).toEqual(auditEntriesQueryOf(second));
    expect(
      auditEntriesQuery(auditEntriesQueryOf(first), first).queryKey,
    ).not.toEqual(
      auditEntriesQuery(auditEntriesQueryOf(second), second).queryKey,
    );
  });

  test("a year before 100, as a date field gives it while a year is typed, stays that year", () => {
    inTimeZone("UTC");
    expect(auditLogSearchOf({ from: "0099-12-31" })).toEqual({
      from: "0099-12-31",
    });
    expect(
      auditEntriesQueryOf({ from: "0099-12-31", to: "0099-12-31" }),
    ).toEqual({
      createdAfter: "0099-12-30T23:59:59.999999Z",
      createdBefore: "0100-01-01T00:00:00.000Z",
    });
  });
});

describe("the metadata of an entry", () => {
  const names = new Map([
    [adaId, "Ada Admin (@ada)"],
    [coderId, "Coder (@coder)"],
    [providerId, "Example IdP (example-idp)"],
  ]);

  test("lists every key but the outcome in the API's order, with the API's key names", () => {
    expect(
      metadataFieldsOf(
        {
          email: "ada@example.test",
          reason: "password-sign-in-off",
          outcome: "denied",
        },
        names,
      ),
    ).toEqual([
      { key: "email", value: "ada@example.test" },
      { key: "reason", value: "password-sign-in-off" },
    ]);
  });

  test("shows the name and handle or slug for known people and providers, and the raw ID otherwise", () => {
    expect(
      metadataFieldsOf(
        {
          subject: "ada-at-example-idp",
          outcome: "success",
          userId: adaId,
          approvedBy: adaId,
          agentId: coderId,
          providerId,
        },
        names,
      ),
    ).toEqual([
      { key: "subject", value: "ada-at-example-idp" },
      { key: "userId", value: "Ada Admin (@ada)" },
      { key: "approvedBy", value: "Ada Admin (@ada)" },
      { key: "agentId", value: "Coder (@coder)" },
      { key: "providerId", value: "Example IdP (example-idp)" },
    ]);
    expect(
      metadataFieldsOf(
        { role: "admin", outcome: "success", userId: graceId },
        names,
      ),
    ).toEqual([
      { key: "role", value: "admin" },
      { key: "userId", value: graceId },
    ]);
    const team = "ENG · Engineering";
    expect(
      metadataFieldsOf({ teamId: graceId }, new Map([[graceId, team]])),
    ).toEqual([{ key: "teamId", value: team }]);
    expect(metadataFieldsOf({ providerId: graceId }, names)).toEqual([
      { key: "providerId", value: graceId },
    ]);
  });

  test("shows a list as its items joined by commas, an object as compact JSON, and numbers, booleans, and null as written", () => {
    expect(
      metadataFieldsOf(
        {
          fields: ["displayName", "issuer"],
          configFields: [],
          detail: { change: "update", slug: "example-idp" },
          limit: 10,
          deactivated: false,
          error: null,
        },
        names,
      ),
    ).toEqual([
      { key: "fields", value: "displayName, issuer" },
      { key: "configFields", value: "" },
      { key: "detail", value: '{"change":"update","slug":"example-idp"}' },
      { key: "limit", value: "10" },
      { key: "deactivated", value: "false" },
      { key: "error", value: "null" },
    ]);
  });

  test("labels each outcome in words, and an entry without a known outcome gets no label", () => {
    expect(
      ["success", "failure", "denied"].map((outcome) => {
        const known = outcomeOf({ outcome });
        return known === null ? null : outcomeLabels[known];
      }),
    ).toEqual(["Success", "Failure", "Denied"]);
    expect(outcomeOf({ outcome: "blocked" })).toBeNull();
    expect(outcomeOf({})).toBeNull();
  });
});
