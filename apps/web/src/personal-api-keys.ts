import {
  type CreatePersonalAccessToken,
  type Scope,
  scopesHeldBy,
  type WorkspaceRole,
} from "@resolay/schema";

export const scopeLabels: Record<Scope, string> = {
  read: "Read",
  "tasks:write": "Create and update tasks",
  "comments:write": "Create comments",
  "webhooks:manage": "Manage webhooks",
  admin: "Admin",
};

export type ExpiryChoice = {
  value: string;
  label: string;
  expiresInDays: number | null;
};

export const defaultExpiry: ExpiryChoice = {
  value: "90-days",
  label: "90 days",
  expiresInDays: 90,
};

export const expiryChoices: readonly ExpiryChoice[] = [
  { value: "7-days", label: "7 days", expiresInDays: 7 },
  { value: "30-days", label: "30 days", expiresInDays: 30 },
  defaultExpiry,
  { value: "1-year", label: "1 year", expiresInDays: 365 },
  { value: "never", label: "No expiration", expiresInDays: null },
];

export type Access = "full" | "restricted";

export type PersonalApiKeyForm = {
  name: string;
  access: Access;
  checkedScopes: readonly Scope[];
  expiry: ExpiryChoice;
};

export function createKeyBody(
  form: PersonalApiKeyForm,
  role: WorkspaceRole,
): CreatePersonalAccessToken {
  return {
    name: form.name,
    scopes:
      form.access === "full"
        ? [...scopesHeldBy(role)]
        : [...form.checkedScopes],
    expiresInDays: form.expiry.expiresInDays,
  };
}
