import type { ActorId, Handle } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  duplicateNames,
  type EligibleActor,
  eligibleActors,
} from "./team-actors.ts";

function person(
  id: string,
  displayName: string,
  handle: string,
  overrides: Partial<EligibleActor> = {},
): EligibleActor {
  return {
    id: id as ActorId,
    kind: "human",
    displayName,
    handle: handle as Handle,
    deactivatedAt: null,
    ...overrides,
  };
}

const ada = person("00000000-0000-4000-8000-000000000001", "Ada Member", "ada");
const bob = person(
  "00000000-0000-4000-8000-000000000002",
  "Bob Outsider",
  "bob",
);
const clara = person(
  "00000000-0000-4000-8000-000000000003",
  "Clara Outsider",
  "clara",
);
const deactivatedMember = person(
  "00000000-0000-4000-8000-000000000004",
  "Dana Gone",
  "dana",
  { deactivatedAt: "2026-01-01T00:00:00.000Z" },
);
const deactivatedOutsider = person(
  "00000000-0000-4000-8000-000000000005",
  "Eli Gone",
  "eli",
  { deactivatedAt: "2026-01-01T00:00:00.000Z" },
);
const memberAgent = person(
  "00000000-0000-4000-8000-000000000006",
  "Bot Member",
  "bot-member",
  { kind: "agent" },
);
const outsiderAgent = person(
  "00000000-0000-4000-8000-000000000007",
  "Bot Outsider",
  "bot-outsider",
  { kind: "agent" },
);

describe("eligibleActors", () => {
  test("public team lists active members first and active non-member humans in others", () => {
    const groups = eligibleActors("public", [ada], [ada, clara, bob]);
    expect(groups.members).toEqual([ada]);
    expect(groups.others).toEqual([bob, clara]);
  });

  test("a private team offers only active members and uses their current names", () => {
    const groups = eligibleActors(
      "private",
      [{ ...ada, displayName: "Earlier display name" }],
      [ada, bob, clara],
      clara.id,
    );
    expect(groups.members).toEqual([ada]);
    expect(groups.others).toEqual([]);
  });

  test("deactivated accounts are excluded from both groups", () => {
    const groups = eligibleActors(
      "public",
      [ada, deactivatedMember],
      [ada, deactivatedMember, deactivatedOutsider, bob],
    );
    expect(groups.members).toEqual([ada]);
    expect(groups.others).toEqual([bob]);
  });

  test("agents are included only when they are team members", () => {
    const groups = eligibleActors(
      "public",
      [ada, memberAgent],
      [ada, memberAgent, outsiderAgent, bob],
    );
    expect(groups.members).toEqual([ada, memberAgent]);
    expect(groups.others).toEqual([bob]);
  });

  test("places the current person first in their group whether joined or not", () => {
    const unjoined = eligibleActors(
      "public",
      [ada],
      [ada, bob, clara],
      clara.id,
    );
    expect(unjoined.members).toEqual([ada]);
    expect(unjoined.others).toEqual([clara, bob]);

    const joined = eligibleActors(
      "public",
      [ada, bob],
      [ada, bob, clara],
      bob.id,
    );
    expect(joined.members).toEqual([bob, ada]);
    expect(joined.others).toEqual([clara]);
  });

  test("someone already a member is not repeated in others", () => {
    const groups = eligibleActors("public", [ada, bob], [ada, bob, clara]);
    expect(groups.members).toEqual([ada, bob]);
    expect(groups.others).toEqual([clara]);
  });
});

describe("duplicateNames", () => {
  test("returns only display names shared by more than one actor", () => {
    const otherAda = person(
      "00000000-0000-4000-8000-000000000008",
      "Ada Member",
      "ada2",
    );
    expect([...duplicateNames([ada, bob, otherAda])]).toEqual(["Ada Member"]);
  });
});
