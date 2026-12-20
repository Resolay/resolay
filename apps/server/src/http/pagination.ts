import type { ValidationIssue } from "@resolay/schema";
import { z } from "zod";

const CursorId = z.uuid();

export const unknownCursor: ValidationIssue = {
  in: "query",
  pointer: "/cursor",
  detail: "Unknown cursor.",
};

export type PageStart =
  | { valid: true; after: string | null }
  | { valid: false; errors: ValidationIssue[] };

export function decodeCursor(
  cursor: string | undefined,
  pattern?: RegExp,
): PageStart {
  if (cursor === undefined) return { valid: true, after: null };
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const valid = pattern
    ? pattern.test(decoded)
    : CursorId.safeParse(decoded).success;
  return valid && Buffer.from(decoded).toString("base64url") === cursor
    ? { valid: true, after: decoded }
    : { valid: false, errors: [unknownCursor] };
}

export function pageOf<Row extends { id: string }, Item>(
  rows: readonly Row[],
  limit: number,
  toItem: (row: Row) => Item,
): { data: Item[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    data: items.map(toItem),
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(last.id).toString("base64url")
        : null,
  };
}
