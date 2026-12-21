import { Outcome } from "@resolay/schema";

export function sampleOutcome(name: string) {
  return Outcome.parse({
    id: crypto.randomUUID(),
    name,
    version: 1,
    description: "",
    state: "backlog",
    leadId: null,
    leadTeamId: null,
    startOn: null,
    targetOn: null,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    teams: [],
    progress: null,
    taskCounts: {
      triage: 0,
      backlog: 0,
      unstarted: 0,
      started: 0,
      completed: 0,
      canceled: 0,
    },
  });
}
