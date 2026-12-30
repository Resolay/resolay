export const teamSettingsSections = {
  general: "General",
  members: "Members",
  access: "Access",
  statuses: "Statuses",
  labels: "Labels",
  templates: "Templates",
  "pull-requests": "Pull requests",
  "chat-channels": "Chat channels",
  webhooks: "Webhooks",
  "delete-team": "Delete team",
} as const;
export type TeamSettingsSection = keyof typeof teamSettingsSections;

export function isTeamSettingsSection(id: string): id is TeamSettingsSection {
  return Object.hasOwn(teamSettingsSections, id);
}
