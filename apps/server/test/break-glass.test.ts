import { describe, expect, test, vi } from "vitest";
import {
  breakGlassWarning,
  recordBreakGlassAtStart,
} from "../src/auth/break-glass.ts";
import {
  allowedOnlyByBreakGlass,
  passwordSignInAllowed,
} from "../src/auth/sign-in-paths.ts";
import { parseConfig } from "../src/config.ts";
import { database } from "../src/db/client.ts";
import { createDatabase } from "./database.ts";

describe("who may sign in with a password", () => {
  const roles = ["admin", "member"] as const;
  const localLogins = ["all", "admins"] as const;
  const switches = [true, false] as const;

  function expected(
    role: (typeof roles)[number],
    localLogin: (typeof localLogins)[number],
    breakGlass: boolean,
    providerEnabled: boolean,
  ): { allowed: boolean; onlyByBreakGlass: boolean } {
    if (role === "member") {
      return { allowed: localLogin === "all", onlyByBreakGlass: false };
    }
    return {
      allowed: breakGlass || !providerEnabled,
      onlyByBreakGlass: breakGlass && providerEnabled,
    };
  }

  const table = roles.flatMap((role) =>
    localLogins.flatMap((localLogin) =>
      switches.flatMap((breakGlass) =>
        switches.map((providerEnabled) => ({
          role,
          localLogin,
          breakGlass,
          providerEnabled,
          ...expected(role, localLogin, breakGlass, providerEnabled),
        })),
      ),
    ),
  );

  test.each(table)(
    "a $role under localLogin $localLogin with break-glass $breakGlass and a provider enabled $providerEnabled: allowed $allowed, only by break-glass $onlyByBreakGlass",
    ({ role, allowed, onlyByBreakGlass, ...policy }) => {
      expect(passwordSignInAllowed(role, policy)).toBe(allowed);
      expect(allowedOnlyByBreakGlass(role, policy)).toBe(onlyByBreakGlass);
    },
  );

  test("the table covers every role, policy, break-glass state and provider state", () => {
    expect(table).toHaveLength(16);
  });
});

describe("RESOLAY_BREAK_GLASS", () => {
  const requiredEnvironment = {
    DATABASE_URL: "postgres://resolay@db.example.test:5432/resolay",
    RESOLAY_PUBLIC_URL: "https://resolay.example.test",
    RESOLAY_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
  };
  const breakGlassOf = (environment: Record<string, string>) =>
    parseConfig({ ...requiredEnvironment, ...environment }).breakGlass;

  test("is off when unset or empty, and on only for on", () => {
    expect(breakGlassOf({})).toBe(false);
    expect(breakGlassOf({ RESOLAY_BREAK_GLASS: "" })).toBe(false);
    expect(breakGlassOf({ RESOLAY_BREAK_GLASS: "off" })).toBe(false);
    expect(breakGlassOf({ RESOLAY_BREAK_GLASS: "on" })).toBe(true);
  });

  test("refuses any other value", () => {
    for (const value of ["true", "1", "ON", "yes"]) {
      expect(() => breakGlassOf({ RESOLAY_BREAK_GLASS: value }), value).toThrow(
        /RESOLAY_BREAK_GLASS/,
      );
    }
  });
});

describe("starting the server with break-glass on", () => {
  async function startupRows(
    config: Parameters<typeof recordBreakGlassAtStart>[1],
  ) {
    const { pool } = await createDatabase();
    const warnings = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    let written: unknown[];
    try {
      await recordBreakGlassAtStart(database(pool), config);
    } finally {
      written = warnings.mock.calls.map(([line]) => line);
      warnings.mockRestore();
    }
    const { rows } = await pool.query(
      "SELECT action, outcome, user_id, ip, detail FROM auth_audit",
    );
    return { rows, warnings: written };
  }

  test.each(["all", "api"] as const)(
    "a %s process records one set-policy audit row and warns once",
    async (role) => {
      expect(await startupRows({ breakGlass: true, role })).toEqual({
        rows: [
          {
            action: "set-policy",
            outcome: "success",
            user_id: null,
            ip: null,
            detail: { breakGlass: "on", via: "environment" },
          },
        ],
        warnings: [breakGlassWarning],
      });
    },
  );

  test("a worker process, which serves no sign-in, records nothing", async () => {
    expect(await startupRows({ breakGlass: true, role: "worker" })).toEqual({
      rows: [],
      warnings: [],
    });
  });

  test("with break-glass off nothing is recorded", async () => {
    expect(await startupRows({ breakGlass: false, role: "all" })).toEqual({
      rows: [],
      warnings: [],
    });
  });
});
