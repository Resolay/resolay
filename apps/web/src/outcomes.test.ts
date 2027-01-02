import { OutcomeState } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { sampleOutcome } from "./outcome-fixture.ts";
import {
  outcomeSearch,
  projectTaskSearch,
  visibleOutcomes,
} from "./outcome-search.ts";

describe("outcomeSearch", () => {
  test("keeps valid team, state, archived, q and sort parameters", () => {
    expect(
      outcomeSearch({
        team: "ENG",
        state: "started",
        archived: "true",
        q: "failover",
        sort: "target",
      }),
    ).toEqual({
      team: "ENG",
      state: "started",
      archived: true,
      q: "failover",
      sort: "target",
    });
    expect(outcomeSearch({ state: "all" })).toEqual({ state: "all" });
    expect(outcomeSearch({ state: "done", sort: "invalid", q: "" })).toEqual(
      {},
    );
  });
});

describe("visibleOutcomes", () => {
  const alpha = { ...sampleOutcome("Alpha"), targetOn: "2027-02-01" };
  const beta = { ...sampleOutcome("beta"), targetOn: null };
  const gamma = { ...sampleOutcome("Gamma"), targetOn: "2026-12-31" };
  const all = [beta, alpha, gamma];

  test("filters by case-insensitive, NFKC-normalized words with spaces around", () => {
    const jp = {
      ...sampleOutcome("請求書カットオーバー API2"),
      targetOn: null,
    };
    expect(
      visibleOutcomes([...all, jp], { q: " ALPH " }).map((item) => item.name),
    ).toEqual(["Alpha"]);
    expect(
      visibleOutcomes([...all, jp], { q: "  ａｐｉ２　ｶｯﾄｵｰﾊﾞｰ  " }).map(
        (item) => item.name,
      ),
    ).toEqual(["請求書カットオーバー API2"]);
  });

  test("hides completed and canceled projects only while no state is chosen", () => {
    const states = OutcomeState.options.map((state) => ({
      ...sampleOutcome(state),
      state,
    }));
    const shown = (state?: "all") =>
      visibleOutcomes(states, { state }).map((item) => item.name);
    expect(shown()).toEqual(["backlog", "planned", "started", "paused"]);
    expect(shown("all")).toEqual(OutcomeState.options);
  });

  test("orders by target date with missing target dates last", () => {
    expect(
      visibleOutcomes(all, { sort: "target" }).map((item) => item.name),
    ).toEqual(["Gamma", "Alpha", "beta"]);
  });

  test("orders by name case-insensitively", () => {
    expect(
      visibleOutcomes(all, { sort: "name" }).map((item) => item.name),
    ).toEqual(["Alpha", "beta", "Gamma"]);
  });
});

describe("projectTaskSearch", () => {
  test("keeps multi-team filters, quick filters, and tasksTeam while dropping team-only filters", () => {
    expect(
      projectTaskSearch({
        priority: "1",
        assignee: "me",
        holder: "none",
        due: "overdue",
        updated: "older60",
        q: "invoice",
        blocked: "true",
        finished: "7d",
        tasksTeam: "ENG",
        status: "00000000-0000-0000-0000-000000000001",
        label: "none",
        project: "none",
      }),
    ).toEqual({
      priority: 1,
      assignee: "me",
      holder: "none",
      due: "overdue",
      updated: "older60",
      q: "invoice",
      blocked: true,
      finished: "7d",
      tasksTeam: "ENG",
    });
  });
});
