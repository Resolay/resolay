import { type TeamKey, updateTeamRoute } from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { test } from "./test.ts";

export function teamCleanup() {
  const teams: { api: Client; key: TeamKey }[] = [];
  test.afterEach(async () => {
    for (const { api, key } of teams.splice(0)) {
      await api.request(updateTeamRoute, {
        params: { key },
        body: { visibility: "private" },
      });
    }
  });
  return (api: Client, key: TeamKey) => teams.push({ api, key });
}
