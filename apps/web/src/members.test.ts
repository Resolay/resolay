import { Invite, ListedUser } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  actionsOf,
  everyMember,
  filterMembers,
  type MemberFilter,
  type MemberRow,
  memberRowsOf,
  nameOf,
  withoutTwoFactor,
} from "./members.ts";

function person(
  n: number,
  fields: Partial<{
    displayName: string;
    handle: string;
    email: string;
    role: "admin" | "member";
    workspaceRole: "owner";
    breakGlass: boolean;
    deactivatedAt: string | null;
    totpEnabled: boolean;
  }> = {},
): ListedUser {
  return ListedUser.parse({
    id: `0190f6a0-0000-7000-8000-00000000000${n}`,
    kind: "human",
    handle: `person-${n}`,
    displayName: `Person ${n}`,
    email: `person-${n}@example.test`,
    role: "member",
    workspaceRole: fields.role ?? "member",
    breakGlass: false,
    createdAt: "2026-12-01T09:00:00.000Z",
    deactivatedAt: null,
    totpEnabled: false,
    ...fields,
  });
}

function invite(
  n: number,
  fields: Partial<{ email: string; role: "admin" | "member" }> = {},
): Invite {
  return Invite.parse({
    id: `0190f6a0-0000-7000-8000-00000000010${n}`,
    email: `invitee-${n}@example.test`,
    role: "member",
    createdById: "0190f6a0-0000-7000-8000-000000000001",
    createdAt: "2026-12-10T09:00:00.000Z",
    expiresAt: "2026-12-17T09:00:00.000Z",
    ...fields,
  });
}

const ada = person(1, {
  displayName: "Ada Admin",
  handle: "ada",
  email: "ada@example.test",
  role: "admin",
  workspaceRole: "owner",
  breakGlass: true,
});
const grace = person(2, {
  displayName: "Grace Hopper",
  handle: "grace",
  email: "grace@example.test",
  role: "admin",
});
const linus = person(3, {
  displayName: "Linus Pauling",
  handle: "lpauling",
  email: "chemist@example.test",
});
const otto = person(4, {
  displayName: "Otto Gone",
  handle: "otto",
  deactivatedAt: "2026-12-05T09:00:00.000Z",
});
const adminInvite = invite(1, { email: "boss@example.test", role: "admin" });
const memberInvite = invite(2, { email: "new.hire@example.test" });

function rowsSeenBy(me: ListedUser): MemberRow[] {
  return memberRowsOf(
    [ada, grace, linus, otto],
    [adminInvite, memberInvite],
    me,
  );
}

function shownNames(filter: Partial<MemberFilter>): string[] {
  return filterMembers(rowsSeenBy(grace), { ...everyMember, ...filter }).map(
    nameOf,
  );
}

describe("memberRowsOf", () => {
  test("people keep the server's order and invites come after every person", () => {
    const rows = memberRowsOf([otto, ada], [memberInvite, adminInvite], grace);
    expect(rows.map(nameOf)).toEqual([
      "Otto Gone",
      "Ada Admin",
      "new.hire@example.test",
      "boss@example.test",
    ]);
  });

  test("a person with no deactivation is active, a deactivated person is suspended, and an invite is pending", () => {
    expect(rowsSeenBy(grace).map(({ status }) => status)).toEqual([
      "active",
      "active",
      "active",
      "suspended",
      "pending",
      "pending",
    ]);
  });

  test("the break-glass admin's row is locked, and so is the signed-in admin's own row", () => {
    const locks = rowsSeenBy(grace).flatMap((row) =>
      row.kind === "person" ? [[row.user.handle, row.lock]] : [],
    );
    expect(locks).toEqual([
      ["ada", "break-glass"],
      ["grace", "self"],
      ["lpauling", null],
      ["otto", null],
    ]);
  });

  test("the break-glass admin's row is locked as break-glass even when it is the signed-in admin's own row", () => {
    const [own] = rowsSeenBy(ada);
    expect(own).toMatchObject({ kind: "person", lock: "break-glass" });
  });
});

describe("filterMembers", () => {
  test("no filter shows every row", () => {
    expect(shownNames({})).toHaveLength(6);
  });

  test("the search matches a person's display name, handle or email, ignoring case and surrounding spaces", () => {
    expect(shownNames({ query: "  PAULING " })).toEqual(["Linus Pauling"]);
    expect(shownNames({ query: "lpaul" })).toEqual(["Linus Pauling"]);
    expect(shownNames({ query: "@lpauling" })).toEqual(["Linus Pauling"]);
    expect(shownNames({ query: "Chemist@Example" })).toEqual(["Linus Pauling"]);
  });

  test("the search matches an invite by its email", () => {
    expect(shownNames({ query: "new.hire" })).toEqual([
      "new.hire@example.test",
    ]);
  });

  test("a search that matches nothing shows no row", () => {
    expect(shownNames({ query: "nobody" })).toEqual([]);
  });

  test("the role filter keeps the people and the invites with that role", () => {
    expect(shownNames({ role: "owner" })).toEqual(["Ada Admin"]);
    expect(shownNames({ role: "admin" })).toEqual([
      "Grace Hopper",
      "boss@example.test",
    ]);
    expect(shownNames({ role: "member" })).toEqual([
      "Linus Pauling",
      "Otto Gone",
      "new.hire@example.test",
    ]);
  });

  test("the status filter keeps the rows in that status, so Pending invite keeps only invites", () => {
    expect(shownNames({ status: "suspended" })).toEqual(["Otto Gone"]);
    expect(shownNames({ status: "pending" })).toEqual([
      "boss@example.test",
      "new.hire@example.test",
    ]);
    expect(shownNames({ status: "active" })).toEqual([
      "Ada Admin",
      "Grace Hopper",
      "Linus Pauling",
    ]);
  });

  test("a row is shown only when it matches the search, the role and the status together", () => {
    expect(
      shownNames({ query: "example.test", role: "admin", status: "pending" }),
    ).toEqual(["boss@example.test"]);
    expect(shownNames({ query: "otto", status: "active" })).toEqual([]);
  });
});

describe("actionsOf", () => {
  function actionKinds(handleOrEmail: string, me = grace) {
    const row = rowsSeenBy(me).find((each) =>
      each.kind === "person"
        ? each.user.handle === handleOrEmail
        : each.invite.email === handleOrEmail,
    );
    if (row === undefined) throw new Error(`No row for ${handleOrEmail}`);
    return actionsOf(row).map(({ kind }) => kind);
  }

  test("an active person can have their role changed or be suspended", () => {
    expect(actionKinds("lpauling")).toEqual(["change-role", "suspend"]);
  });

  test("a suspended person can have their role changed or be unsuspended", () => {
    expect(actionKinds("otto")).toEqual(["change-role", "unsuspend"]);
  });

  test("the break-glass admin's row and the signed-in admin's own row offer no action", () => {
    expect(actionKinds("ada")).toEqual([]);
    expect(actionKinds("grace")).toEqual([]);
    expect(actionKinds("ada", ada)).toEqual([]);
  });

  test("another admin's row offers actions to an admin who is not them", () => {
    expect(actionKinds("grace", ada)).toEqual(["change-role", "suspend"]);
  });

  test("an owner's row offers its actions to another owner and none to an admin who is not an owner", () => {
    const olga = person(7, { role: "admin", workspaceRole: "owner" });
    const seenBy = (me: ListedUser) =>
      memberRowsOf([olga], [], me).map((row) => [
        row.kind === "person" && row.lock,
        actionsOf(row).map(({ kind }) => kind),
      ]);
    expect(seenBy(ada)).toEqual([[null, ["change-role", "suspend"]]]);
    expect(seenBy(grace)).toEqual([["owner", []]]);
  });

  test("an invite can be revoked", () => {
    expect(actionKinds("boss@example.test")).toEqual(["revoke"]);
  });

  test("a person with two-factor authentication on can also have it reset, whether active or suspended", () => {
    const rows = memberRowsOf(
      [
        person(5, { handle: "tess", totpEnabled: true }),
        person(6, {
          handle: "sam",
          totpEnabled: true,
          deactivatedAt: "2026-12-05T09:00:00.000Z",
        }),
      ],
      [],
      grace,
    );
    expect(rows.map((row) => actionsOf(row).map(({ kind }) => kind))).toEqual([
      ["change-role", "suspend", "reset-two-factor"],
      ["change-role", "unsuspend", "reset-two-factor"],
    ]);
  });

  test("a reset shows that person's two-factor authentication off and leaves everyone else as they were", () => {
    const tess = person(5, { handle: "tess", totpEnabled: true });
    const sam = person(6, { handle: "sam", totpEnabled: true });
    expect(withoutTwoFactor(tess, tess.id)).toEqual({
      ...tess,
      totpEnabled: false,
    });
    expect(withoutTwoFactor(sam, tess.id)).toBe(sam);
  });

  test("two-factor authentication on the break-glass admin's row or the signed-in admin's own row is not offered for reset", () => {
    const rows = memberRowsOf(
      [
        { ...ada, totpEnabled: true },
        { ...grace, totpEnabled: true },
      ],
      [],
      grace,
    );
    expect(rows.map(actionsOf)).toEqual([[], []]);
  });
});
