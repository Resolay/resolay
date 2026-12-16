import type { Config } from "../config.ts";
import type { Queryable } from "../db/client.ts";
import { audit } from "./audit.ts";

export const breakGlassWarning =
  "Warning: RESOLAY_BREAK_GLASS is on, so admin password sign-in is open. Set it to off and restart the server when you are done.\n";

export async function recordBreakGlassAtStart(
  db: Queryable,
  { breakGlass, role }: Pick<Config, "breakGlass" | "role">,
): Promise<void> {
  if (!breakGlass || role === "worker") return;
  await audit(db, {
    action: "set-policy",
    outcome: "success",
    userId: null,
    detail: { breakGlass: "on", via: "environment" },
  });
  process.stderr.write(breakGlassWarning);
}
