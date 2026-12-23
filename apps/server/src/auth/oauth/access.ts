import {
  accessOf,
  type McpEndpoint,
  type OAuthAccess,
  type Scope,
} from "@resolay/schema";
import type { OAuthGrantScopes } from "../../db/schema.ts";

export type Access = OAuthAccess;

export const grantScopesOf: Record<Access, OAuthGrantScopes> = {
  full: ["read", "write"],
  read: ["read"],
};

export const tokenScopesOf: Record<Access, Scope[]> = {
  full: ["read", "tasks:write", "comments:write"],
  read: ["read"],
};

export function scopeAnswerOf(access: Access): string {
  return grantScopesOf[access].join(" ");
}

export function within(asked: Access, held: Access): boolean {
  return asked === "read" || held === "full";
}

export function capAccess(access: Access, maximum: Access): Access {
  return within(access, maximum) ? access : maximum;
}

export function accessOn(endpoint: McpEndpoint, asked: Access): Access {
  return endpoint === "/mcp/readonly" ? "read" : asked;
}

const scopeNames = new Set(["read", "write"]);

export function parseScope(value: string): Access | null {
  const names = value.split(/[ ,]+/).filter((name) => name !== "");
  if (names.some((name) => !scopeNames.has(name))) return null;
  return accessOf(names);
}
