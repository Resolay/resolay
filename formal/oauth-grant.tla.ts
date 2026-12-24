type AgentId = "coder" | "writer";
type Actor = "approver" | AgentId;
type Approval = { choice: Actor; subject: Actor };
type Grant = Approval & {
  entitledAtCommit: boolean;
  phase: "code" | "exchanged" | "refreshed";
  token: Actor | null;
};

const mutation = {};
const grantOptions = {
  lockAgent: true,
  endOnDemotion: true,
  restoreOnPromotion: false,
  issueForSubject: true,
  refuseUnavailableAgent: true,
  ...mutation,
};

let approver: "admin" | "member" | "inactive" = "admin";
const agentActive: Record<AgentId, boolean> = { coder: true, writer: true };
let clientEnabled = true;
let approval: Approval | null = null;
const grants: (Grant | null)[] = [];
const endedSlots = [false, false];
const demotedGrants: (Grant | null)[] = [];
let usedAsAnother = false;

function isEntitled(subject: Actor): boolean {
  return (
    subject === "approver" || (approver === "admin" && agentActive[subject])
  );
}

function endGrants(
  affected: (grant: Grant, slot: number) => boolean,
  remove = true,
) {
  for (const [slot, grant] of grants.entries()) {
    if (!grant || !affected(grant, slot)) continue;
    endedSlots[slot] = true;
    if (remove) grants[slot] = null;
  }
}

function issueToken(slot: number, phase: Grant["phase"]) {
  const grant = grants[slot];
  if (!grant) return;
  grants[slot] = {
    ...grant,
    phase,
    token: grantOptions.issueForSubject ? grant.subject : "approver",
  };
}

export const checkApproval = (choice: Actor) => {
  if (approval || grants.length === 2) return;
  if (!clientEnabled || approver === "inactive") return;
  const available = isEntitled(choice);
  if (!available && grantOptions.refuseUnavailableAgent) return;
  approval = { choice, subject: available ? choice : "approver" };
};

export const commitApproval = () => {
  if (!approval) return;
  grants.push({
    ...approval,
    entitledAtCommit: isEntitled(approval.subject),
    phase: "code",
    token: null,
  });
  approval = null;
};

export const exchangeCode = (slot: 0 | 1) => {
  if (approver === "inactive" || !clientEnabled) return;
  if (grants[slot]?.phase === "code") issueToken(slot, "exchanged");
};

export const refreshToken = (slot: 0 | 1) => {
  if (approver === "inactive" || !clientEnabled) return;
  if (grants[slot]?.phase === "exchanged") issueToken(slot, "refreshed");
};

export const useAccessToken = (slot: 0 | 1) => {
  const grant = grants[slot];
  if (!grant?.token || !clientEnabled) return;
  usedAsAnother ||= grant.token !== grant.choice;
};

export const revokeGrant = (slot: 0 | 1) => {
  endGrants((_, ending) => ending === slot);
};

export const deactivateAgent = (agent: AgentId) => {
  if (!agentActive[agent]) return;
  if (grantOptions.lockAgent && approval?.subject === agent) return;
  agentActive[agent] = false;
  endGrants((grant) => grant.subject === agent);
};

export const reactivateAgent = (agent: AgentId) => {
  agentActive[agent] = true;
};

export const deactivateApprover = () => {
  if (approval) return;
  approver = "inactive";
  endGrants(() => true);
};

export const demoteApprover = () => {
  if (approval || approver !== "admin") return;
  approver = "member";
  if (grantOptions.restoreOnPromotion) {
    for (const grant of grants) demotedGrants.push(grant);
  }
  endGrants(
    (grant) => grant.subject !== "approver",
    grantOptions.endOnDemotion,
  );
};

export const restoreApprover = () => {
  if (approval) return;
  approver = "admin";
  for (const [slot, grant] of demotedGrants.entries()) grants[slot] = grant;
};

export const disableClient = () => {
  if (approval) return;
  clientEnabled = false;
  endGrants(() => true);
};

export const tokenActsAsGrantSubject = () =>
  !usedAsAnother &&
  grants.every((grant) => !grant?.token || grant.token === grant.subject);

export const endedGrantsStayEnded = () =>
  grants.every((grant, slot) => !grant || !endedSlots[slot]);

export const liveAgentGrantIsEntitled = () =>
  grants.every((grant) => !grant || isEntitled(grant.subject));

export const agentGrantNeedsChoice = () =>
  grants.every(
    (grant) =>
      !grant || (grant.subject === grant.choice && grant.entitledAtCommit),
  );

export const oauthGrantCoverage = {
  get twoAgents() {
    const [first, second] = grants;
    return (
      first?.subject === "coder" &&
      first.phase === "refreshed" &&
      second?.subject === "writer" &&
      second.phase === "refreshed"
    );
  },
};
