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
  const linusOnly = ["Linus Pauling"];

  test.each<[string, Partial<MemberFilter>, string[]]>([
    [
      "no filter",
      {},
      [
        "Ada Admin",
        "Grace Hopper",
        "Linus Pauling",
        "Otto Gone",
        "boss@example.test",
        "new.hire@example.test",
      ],
    ],
    ["a display name with case and spaces", { query: "  PAULING " }, linusOnly],
    ["a handle", { query: "lpaul" }, linusOnly],
    ["a handle with @", { query: "@lpauling" }, linusOnly],
    ["a person's email", { query: "Chemist@Example" }, linusOnly],
    ["an invite's email", { query: "new.hire" }, ["new.hire@example.test"]],
    ["a search that matches nothing", { query: "nobody" }, []],
    ["the owner role", { role: "owner" }, ["Ada Admin"]],
    [
      "the admin role",
      { role: "admin" },
      ["Grace Hopper", "boss@example.test"],
    ],
    [
      "the member role",
      { role: "member" },
      ["Linus Pauling", "Otto Gone", "new.hire@example.test"],
    ],
    ["the suspended status", { status: "suspended" }, ["Otto Gone"]],
    [
      "Pending invite",
      { status: "pending" },
      ["boss@example.test", "new.hire@example.test"],
    ],
    [
      "the active status",
      { status: "active" },
      ["Ada Admin", "Grace Hopper", "Linus Pauling"],
    ],
    [
      "search, role and status together",
      { query: "example.test", role: "admin", status: "pending" },
      ["boss@example.test"],
    ],
    ["a search outside the status", { query: "otto", status: "active" }, []],
  ])("%s shows its rows", (_, filter, names) => {
    expect(shownNames(filter)).toEqual(names);
  });
});

describe("actionsOf", () => {
  function actionKinds(handleOrEmail: string, me: ListedUser) {
    const row = rowsSeenBy(me).find((each) =>
      each.kind === "person"
        ? each.user.handle === handleOrEmail
        : each.invite.email === handleOrEmail,
    );
    if (row === undefined) throw new Error(`No row for ${handleOrEmail}`);
    return actionsOf(row).map(({ kind }) => kind);
  }

  test.each<[string, string, ListedUser, string[]]>([
    ["an active person", "lpauling", grace, ["change-role", "suspend"]],
    ["a suspended person", "otto", grace, ["change-role", "unsuspend"]],
    ["the break-glass admin", "ada", grace, []],
    ["the signed-in admin", "grace", grace, []],
    ["the break-glass admin to themself", "ada", ada, []],
    ["another admin", "grace", ada, ["change-role", "suspend"]],
    ["an invite", "boss@example.test", grace, ["revoke"]],
  ])("offers the actions for %s", (_, row, me, actions) => {
    expect(actionKinds(row, me)).toEqual(actions);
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
