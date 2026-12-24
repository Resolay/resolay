import type {
  OAuthAccess,
  OAuthConsent,
  OAuthConsentAgent,
  OAuthDecision,
} from "@resolay/schema";

export type ConsentSubject =
  | { kind: "self" }
  | { kind: "agent"; agent: OAuthConsentAgent };

const self: ConsentSubject = { kind: "self" };

export function chosenSubject(
  { agents = [] }: Pick<OAuthConsent, "agents">,
  chosen: string | null,
): ConsentSubject | null {
  if (chosen === "self") return self;
  if (chosen === null && agents.length === 0) return self;
  const agent = agents.find(({ id }) => id === chosen);
  return agent === undefined ? null : { kind: "agent", agent };
}

export function approvalOf(
  { agents = [] }: Pick<OAuthConsent, "agents">,
  subject: ConsentSubject | null,
): { decision?: OAuthDecision; label: string } {
  if (subject === null) return { label: "Approve" };
  if (subject.kind === "agent") {
    return {
      decision: "approve-as-agent",
      label: `Approve as @${subject.agent.handle}`,
    };
  }
  return {
    decision: "approve",
    label: agents.length === 0 ? "Approve" : "Approve as yourself",
  };
}

export function selectedAccess(
  offered: OAuthAccess,
  selected: OAuthAccess,
): OAuthAccess {
  return offered === "read" ? "read" : selected;
}

export function readableTeams(
  { agents }: Pick<OAuthConsent, "agents">,
  subject: ConsentSubject,
): string {
  if (subject.kind === "self") {
    return agents === undefined
      ? "The Teams you belong to"
      : "Every Team, as you are a workspace admin";
  }
  const { teams } = subject.agent;
  return teams.length === 0
    ? "None until the agent joins a Team"
    : teams.map(({ name, key }) => `${name} (${key})`).join(", ");
}

export function accessHint(
  access: OAuthAccess,
  subject: ConsentSubject,
): string {
  const agent = subject.kind === "agent" ? subject.agent : null;
  const reads = `Read what ${agent === null ? "your account" : `@${agent.handle}`} can see`;
  if (access === "read") return `${reads}, and change nothing.`;
  const tasks = "create and update tasks and task labels";
  const comments = "create, edit, and delete comments";
  return agent === null
    ? `${reads}; ${tasks}; ${comments}; and mark notifications.`
    : `${reads}; ${tasks}; and ${comments}.`;
}

export function approvalDestination({
  redirectHost,
  redirectAppScheme,
}: Pick<OAuthConsent, "redirectHost" | "redirectAppScheme">): string {
  if (redirectAppScheme === null) return redirectHost ?? "";
  const app = `the app that handles ${redirectAppScheme}:`;
  return redirectHost === null ? app : `${app} (${redirectHost})`;
}
