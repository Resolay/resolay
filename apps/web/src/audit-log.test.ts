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
  test("keeps each known type once, in the order the API lists the types, and drops unknown types", () => {
    expect(
      auditLogSearchOf({ type: "userUpdate,bogus,login,userUpdate" }),
    ).toEqual({ type: "login,userUpdate" });
  });

  test("keeps a UUID actor and real YYYY-MM-DD days as given", () => {
    expect(
      auditLogSearchOf({ actor: adaId, from: "2026-12-01", to: "2026-12-19" }),
    ).toEqual({ actor: adaId, from: "2026-12-01", to: "2026-12-19" });
  });

  test("lowercases a valid uppercase actor UUID", () => {
    expect(auditLogSearchOf({ actor: adaId.toUpperCase() }).actor).toBe(adaId);
  });

  test("drops a type list with no known type, an actor that is not a UUID, and dates that are not real YYYY-MM-DD days", () => {
    expect(
      auditLogSearchOf({
        type: "Login",
        actor: "ada",
        from: "2026-02-30",
        to: "19/12/2026",
      }),
    ).toEqual({});
    expect(
      auditLogSearchOf({ type: 1, actor: 2, from: 20261201, to: "2026-12-1" }),
    ).toEqual({});
  });

  test("turns Hide sign-ins on only for true, as the URL or the switch gives it", () => {
    expect(auditLogSearchOf({ hideSignIns: true })).toEqual({
      hideSignIns: true,
    });
    expect(auditLogSearchOf({ hideSignIns: "true" })).toEqual({
      hideSignIns: true,
    });
    expect(auditLogSearchOf({ hideSignIns: false })).toEqual({});
    expect(auditLogSearchOf({ hideSignIns: "yes" })).toEqual({});
  });

  test("leaves out a cleared filter, so it leaves the URL", () => {
    expect(
      auditLogSearchOf({
        type: "",
        actor: "",
        from: "",
        to: "",
        hideSignIns: false,
      }),
    ).toEqual({});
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

  test("ignores a parameter given more than once", () => {
    expect(
      auditLogSearchOf({
        type: ["login", "logout"],
        actor: [adaId, graceId],
        from: ["2026-12-01", "2026-12-02"],
        to: ["2026-12-01", "2026-12-02"],
        hideSignIns: [true, true],
      }),
    ).toEqual({});
  });

  test("leaves Hide sign-ins off for no, 0, and false, and the API query then asks for sign-ins too", () => {
    for (const off of ["no", "0", 0, "false", false]) {
      const search = auditLogSearchOf({ hideSignIns: off });
      expect(search.hideSignIns).toBeUndefined();
      expect(auditEntriesQueryOf(search)).toEqual({});
    }
  });

  test("drops year 0000, which no calendar has, and keeps years 0001 and 9999", () => {
    expect(auditLogSearchOf({ from: "0000-06-01", to: "0000-12-31" })).toEqual(
      {},
    );
    expect(auditLogSearchOf({ from: "0001-01-01", to: "9999-12-31" })).toEqual({
      from: "0001-01-01",
      to: "9999-12-31",
    });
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

  test("drops parameters the page has no control for", () => {
    expect(
      auditLogSearchOf({ limit: 200, cursor: adaId, ip: "127.0.0.1" }),
    ).toEqual({});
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

  test("From starts one microsecond before local midnight of its day and To ends at local midnight after its day, so both days are included", () => {
    inTimeZone("Asia/Tokyo");
    expect(
      auditEntriesQueryOf({ from: "2026-12-01", to: "2026-12-19" }),
    ).toEqual({
      createdAfter: "2026-11-30T14:59:59.999999Z",
      createdBefore: "2026-12-19T15:00:00.000Z",
    });
    expect(auditEntriesQueryOf({ to: "2026-12-31" })).toEqual({
      createdBefore: "2026-12-31T15:00:00.000Z",
    });
  });

  test("on the days clocks move forward or back, the day of From and To lasts from local midnight to the next local midnight, 23 or 25 hours", () => {
    inTimeZone("America/New_York");
    expect(
      auditEntriesQueryOf({ from: "2026-03-08", to: "2026-03-08" }),
    ).toEqual({
      createdAfter: "2026-03-08T04:59:59.999999Z",
      createdBefore: "2026-03-09T04:00:00.000Z",
    });
    expect(
      auditEntriesQueryOf({ from: "2026-11-01", to: "2026-11-01" }),
    ).toEqual({
      createdAfter: "2026-11-01T03:59:59.999999Z",
      createdBefore: "2026-11-02T05:00:00.000Z",
    });
  });

  test("an entry stamped at exactly local midnight of From is after the bound the API compares with, so it is included", () => {
    inTimeZone("Asia/Tokyo");
    const { createdAfter } = auditEntriesQueryOf({ from: "2026-12-01" });
    const localMidnightOfFrom = "2026-11-30T15:00:00.000000Z";
    expect(createdAfter).toBe("2026-11-30T14:59:59.999999Z");
    expect(String(createdAfter) < localMidnightOfFrom).toBe(true);
  });

  test("where clocks move forward at midnight, the day starts at its first instant and To ends at the next day's midnight, not an hour into it", () => {
    inTimeZone("America/Santiago");
    expect(
      auditEntriesQueryOf({ from: "2026-09-06", to: "2026-09-06" }),
    ).toEqual({
      createdAfter: "2026-09-06T03:59:59.999999Z",
      createdBefore: "2026-09-07T03:00:00.000Z",
    });
    expect(auditEntriesQueryOf({ to: "2026-09-05" })).toEqual({
      createdBefore: "2026-09-06T04:00:00.000Z",
    });
  });

  test("a repeated local midnight uses its earliest instant", () => {
    inTimeZone("America/St_Johns");
    expect(
      auditEntriesQueryOf({ from: "2009-11-01", to: "2010-11-06" }),
    ).toEqual({
      createdAfter: "2009-11-01T02:29:59.999999Z",
      createdBefore: "2010-11-07T02:30:00.000Z",
    });
  });

  test("a gap starting before midnight resolves to the first valid time of the day", () => {
    inTimeZone("America/Toronto");
    expect(auditEntriesQueryOf({ from: "1919-03-31" }).createdAfter).toBe(
      "1919-03-31T04:29:59.999999Z",
    );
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

  test("a skipped calendar day keeps both filters and resolves to the next valid instant", () => {
    inTimeZone("Pacific/Apia");
    expect(
      auditLogSearchOf({ from: "2011-12-30", to: "2011-12-30" }),
    ).toMatchObject({ from: "2011-12-30", to: "2011-12-30" });
    expect(
      auditEntriesQueryOf({ from: "2011-12-30", to: "2011-12-30" }),
    ).toEqual({
      createdAfter: "2011-12-30T09:59:59.999999Z",
      createdBefore: "2011-12-30T10:00:00.000Z",
    });
  });

  test("leaves out a bound that falls outside the years 0001 to 9999, which no entry lies beyond", () => {
    inTimeZone("UTC");
    expect(
      auditEntriesQueryOf({ from: "0001-01-01", to: "9999-12-31" }),
    ).toEqual({});
    expect(
      auditEntriesQueryOf({ from: "0001-01-02", to: "9999-12-30" }),
    ).toEqual({
      createdAfter: "0001-01-01T23:59:59.999999Z",
      createdBefore: "9999-12-31T00:00:00.000Z",
    });
    inTimeZone("Asia/Tokyo");
    expect(auditEntriesQueryOf({ from: "0001-01-01" })).toEqual({});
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
