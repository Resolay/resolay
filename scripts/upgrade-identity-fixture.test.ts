import { expect, test } from "vitest";
import { identityFixtureRows } from "./upgrade-common.ts";
import { identityFixtureSql } from "./upgrade-identity-fixture.ts";

const providerId = "019b8a10-1111-7000-8000-00000000000a";
const userId = "019b8a10-2222-7000-8000-00000000000b";
const fixture = {
  providerId,
  clientSecret: "a client secret",
  userId,
  ...identityFixtureRows,
};
const { earlier, later } = identityFixtureRows;
const rowOf = (row: typeof earlier | typeof later) =>
  `('${row.id}', '${userId}', '${providerId}', '${row.subject}', '${row.linkedAt}'`;

test("where the column exists, the later identity goes in already marked as predating the one-per-provider rule", () => {
  const sql = identityFixtureSql(fixture);
  const marked = sql.slice(sql.indexOf("$insert_marked$"), sql.indexOf("ELSE"));
  expect(marked).toContain(
    "INSERT INTO user_identity (id, user_id, provider_id, subject, linked_at, predates_one_per_provider)",
  );
  expect(marked).toContain(`${rowOf(earlier)}, false)`);
  expect(marked).toContain(`${rowOf(later)}, true)`);
});

test("where the column is missing, both identities go in without it", () => {
  const sql = identityFixtureSql(fixture);
  const unmarked = sql.slice(sql.indexOf("ELSE"), sql.indexOf("END IF"));
  expect(unmarked).toContain(
    "INSERT INTO user_identity (id, user_id, provider_id, subject, linked_at)\n",
  );
  expect(unmarked).toContain(`${rowOf(earlier)})`);
  expect(unmarked).toContain(`${rowOf(later)})`);
  expect(unmarked).not.toContain("predates_one_per_provider");
});

test("the column is looked up in information_schema inside one DO block of plain SQL", () => {
  const sql = identityFixtureSql(fixture);
  expect(sql.startsWith("DO $upgrade_identity_fixture$\n")).toBe(true);
  expect(sql.trimEnd().endsWith("$upgrade_identity_fixture$;")).toBe(true);
  expect(sql).toContain("FROM information_schema.columns");
  expect(sql).toContain("column_name = 'predates_one_per_provider'");
  expect(
    sql.split("\n").some((line) => line.trimStart().startsWith("\\")),
  ).toBe(false);
});

test("an ID that is not a UUID never reaches the SQL", () => {
  expect(() =>
    identityFixtureSql({
      ...fixture,
      providerId: "x'); DROP TABLE app_user; --",
    }),
  ).toThrow("The fixture's provider ID");
  expect(() => identityFixtureSql({ ...fixture, userId: "member" })).toThrow(
    'The fixture\'s user ID "member" is not a UUID.',
  );
});

test("a row other than the constant rows is refused", () => {
  expect(() =>
    identityFixtureSql({
      ...fixture,
      later: { ...later, subject: "x' OR '1'='1" },
    }),
  ).toThrow("The fixture's later identity");
});
