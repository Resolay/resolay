import { ActorId } from "@resolay/schema";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  auditEntriesQueryOf,
  auditLogSearchOf,
  metadataFieldsOf,
  outcomeLabels,
  outcomeOf,
} from "./audit-log.ts";

const adaId = "0190f6a0-0000-7000-8000-000000000001";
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

  test("From starts at local midnight of its day and To ends at local midnight after its day, so both days are included", () => {
    inTimeZone("Asia/Tokyo");
    expect(
      auditEntriesQueryOf({ from: "2026-12-01", to: "2026-12-19" }),
    ).toEqual({
      createdAfter: "2026-11-30T15:00:00.000Z",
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
      createdAfter: "2026-03-08T05:00:00.000Z",
      createdBefore: "2026-03-09T04:00:00.000Z",
    });
    expect(
      auditEntriesQueryOf({ from: "2026-11-01", to: "2026-11-01" }),
    ).toEqual({
      createdAfter: "2026-11-01T04:00:00.000Z",
      createdBefore: "2026-11-02T05:00:00.000Z",
    });
  });

  test("a year before 100, as a date field gives it while a year is typed, stays that year", () => {
    inTimeZone("UTC");
    expect(auditLogSearchOf({ from: "0099-12-31" })).toEqual({
      from: "0099-12-31",
    });
    expect(
      auditEntriesQueryOf({ from: "0099-12-31", to: "0099-12-31" }),
    ).toEqual({
      createdAfter: "0099-12-31T00:00:00.000Z",
      createdBefore: "0100-01-01T00:00:00.000Z",
    });
  });
});

describe("the metadata of an entry", () => {
  const names = new Map([
    [adaId, "Ada Admin"],
    [providerId, "Okta"],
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

  test("shows the name of the person in userId and of the provider in providerId when the workspace knows them, and the ID otherwise", () => {
    expect(
      metadataFieldsOf(
        {
          subject: "ada-at-okta",
          outcome: "success",
          userId: adaId,
          providerId,
        },
        names,
      ),
    ).toEqual([
      { key: "subject", value: "ada-at-okta" },
      { key: "userId", value: "Ada Admin" },
      { key: "providerId", value: "Okta" },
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
  });

  test("shows a list as its items joined by commas, an object as compact JSON, and numbers, booleans, and null as written", () => {
    expect(
      metadataFieldsOf(
        {
          fields: ["displayName", "issuer"],
          configFields: [],
          detail: { change: "update", slug: "okta" },
          limit: 10,
          deactivated: false,
          error: null,
        },
        names,
      ),
    ).toEqual([
      { key: "fields", value: "displayName, issuer" },
      { key: "configFields", value: "" },
      { key: "detail", value: '{"change":"update","slug":"okta"}' },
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
