import { OAuthConsentAgent } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  accessHint,
  approvalDestination,
  approvalOf,
  chosenSubject,
  readableTeams,
  selectedAccess,
} from "./oauth-consent.ts";

const coder = OAuthConsentAgent.parse({
  id: "0199a0d2-0000-7000-8000-000000000001",
  handle: "coder",
  displayName: "Coder",
  description: "Writes code",
  teams: [
    { id: "0199a0d2-0000-7000-8000-000000000002", key: "ENG", name: "Eng" },
    { id: "0199a0d2-0000-7000-8000-000000000003", key: "OPS", name: "Ops" },
  ],
});
const asCoder = { kind: "agent", agent: coder } as const;
const asSelf = { kind: "self" } as const;

describe("who the app acts as", () => {
  test("a person with no agent to choose connects as themselves without choosing", () => {
    for (const consent of [{}, { agents: [] }]) {
      const subject = chosenSubject(consent, null);
      expect(subject).toEqual(asSelf);
      expect(approvalOf(consent, subject)).toEqual({
        decision: "approve",
        label: "Approve",
      });
    }
  });

  test("an admin who can choose an agent starts with nothing chosen, and the approval names the choice", () => {
    const consent = { agents: [coder] };
    expect(chosenSubject(consent, null)).toBeNull();
    expect(approvalOf(consent, null)).toEqual({ label: "Approve" });
    expect(chosenSubject(consent, "self")).toEqual(asSelf);
    expect(approvalOf(consent, asSelf)).toEqual({
      decision: "approve",
      label: "Approve as yourself",
    });
    expect(chosenSubject(consent, coder.id)).toEqual(asCoder);
    expect(approvalOf(consent, asCoder)).toEqual({
      decision: "approve-as-agent",
      label: "Approve as @coder",
    });
  });

  const other = OAuthConsentAgent.parse({
    ...coder,
    id: "0199a0d2-0000-7000-8000-000000000004",
  });
  const refetches = [
    { offers: "another agent", consent: { agents: [other] } },
    { offers: "no agent", consent: { agents: [] } },
    { offers: "no list of agents", consent: {} },
  ];

  test.each(refetches)(
    "a chosen agent that is gone once the page offers $offers leaves nothing to approve, also with full access, until the person chooses themselves",
    ({ consent }) => {
      const subject = chosenSubject(consent, coder.id);
      expect(subject).toBeNull();
      expect(approvalOf(consent, subject).decision).toBeUndefined();
      const self = chosenSubject(consent, "self");
      expect(self).toEqual(asSelf);
      expect(approvalOf(consent, self).decision).toBe("approve");
    },
  );
});

describe("what the app can do", () => {
  test("full access that is no longer offered falls back to read only", () => {
    expect(selectedAccess("full", "full")).toBe("full");
    expect(selectedAccess("full", "read")).toBe("read");
    expect(selectedAccess("read", "full")).toBe("read");
  });

  test("the Teams are the agent's own, every Team for an admin, and the joined ones for a member", () => {
    const admin = { agents: [coder] };
    expect(readableTeams(admin, asCoder)).toBe("Eng (ENG), Ops (OPS)");
    expect(
      readableTeams(admin, { kind: "agent", agent: { ...coder, teams: [] } }),
    ).toBe("None until the agent joins a Team");
    expect(readableTeams(admin, asSelf)).toBe(
      "Every Team, as you are a workspace admin",
    );
    expect(readableTeams({}, asSelf)).toBe("The Teams you belong to");
  });

  test("the access of an agent names the agent and leaves out notifications, which only people have", () => {
    expect(accessHint("read", asSelf)).toBe(
      "Read what your account can see, and change nothing.",
    );
    expect(accessHint("full", asSelf)).toBe(
      "Read what your account can see; create and update tasks and task labels; create, edit, and delete comments; and mark notifications.",
    );
    expect(accessHint("read", asCoder)).toBe(
      "Read what @coder can see, and change nothing.",
    );
    expect(accessHint("full", asCoder)).toBe(
      "Read what @coder can see; create and update tasks and task labels; and create, edit, and delete comments.",
    );
  });
});

describe("approvalDestination", () => {
  test("an https or http redirect URI is named by its host", () => {
    expect(
      approvalDestination({
        redirectHost: "client.example.test:8443",
        redirectAppScheme: null,
      }),
    ).toBe("client.example.test:8443");
  });

  test("a private-use redirect URI without a host is named as the app that handles its scheme", () => {
    expect(
      approvalDestination({
        redirectHost: null,
        redirectAppScheme: "com.example.app",
      }),
    ).toBe("the app that handles com.example.app:");
  });

  test("a private-use redirect URI with a host is named as the app that handles its scheme, then the host", () => {
    expect(
      approvalDestination({
        redirectHost: "callback.example.test",
        redirectAppScheme: "com.example.app",
      }),
    ).toBe("the app that handles com.example.app: (callback.example.test)");
  });
});
