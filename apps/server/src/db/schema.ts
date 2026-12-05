import { sql } from "drizzle-orm";
import { check, jsonb, pgTable, smallint, text } from "drizzle-orm/pg-core";

export const workspace = pgTable(
  "workspace",
  {
    id: smallint().primaryKey().default(1),
    name: text().notNull(),
    agentGuidance: text(),
    settings: jsonb().notNull().default({}),
  },
  (table) => [check("workspace_singleton", sql`${table.id} = 1`)],
);
