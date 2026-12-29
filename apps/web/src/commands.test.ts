import type { ActorId, Handle, ProjectId, ProjectKey } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  type CommandGroup,
  earlierTeamTaskRef,
  excerptWindow,
  matchExcerpt,
  matchingCommands,
  mergedByLabel,
  peopleCommands,
  splitAtMatches,
  taskExcerpt,
} from "./commands.ts";

const action = { icon: null, run: () => {} };

const groups: CommandGroup[] = [
  {
    label: "Navigate",
    commands: [
      { id: "inbox", label: "Go to Inbox", ...action },
      { id: "my-tasks", label: "Go to My tasks", ...action },
    ],
  },
  {
    label: "Create",
    commands: [{ id: "create", label: "Create new task", ...action }],
  },
];

describe("matchingCommands", () => {
  test("an empty query keeps every command in its group", () => {
    expect(matchingCommands(groups, "  ")).toEqual(groups);
  });

  test("every word of the query must appear in the label, in any case and order", () => {
    expect(
      matchingCommands(groups, "TASKS go").map(({ label, commands }) => [
        label,
        commands.map(({ id }) => id),
      ]),
    ).toEqual([["Navigate", ["my-tasks"]]]);
  });

  test("a group with no matching command is left out", () => {
    expect(matchingCommands(groups, "inbox").map(({ label }) => label)).toEqual(
      ["Navigate"],
    );
    expect(matchingCommands(groups, "nothing")).toEqual([]);
  });
});

describe("mergedByLabel", () => {
  test("commands registered under the same label join one group in registration order", () => {
    const merged = mergedByLabel([
      {
        label: "ENG-1",
        commands: [{ id: "status", label: "Change status…", ...action }],
      },
      {
        label: "ENG-1",
        commands: [{ id: "subscribe", label: "Subscribe", ...action }],
      },
    ]);
    expect(
      merged.map(({ label, commands }) => [
        label,
        commands.map(({ id }) => id),
      ]),
    ).toEqual([["ENG-1", ["status", "subscribe"]]]);
  });
});

describe("splitAtMatches", () => {
  test.each([
    ["Go to Inbox", " ", ["Go to Inbox"]],
    ["Go to Inbox", "INBOX go", ["", "Go", " to ", "Inbox", ""]],
    ["Go to Inbox", "in inbox", ["Go to ", "Inbox", ""]],
    ["Fix (a.b) and axb", "a.b) [", ["Fix (", "a.b)", " and axb"]],
    ["Go to İzmir", "zmir", ["Go to İ", "zmir", ""]],
    ["カートの配送日時を確認", "ｶｰﾄ", ["", "カート", "の配送日時を確認"]],
    ["ｶｰﾄの配送日時を確認", "カート", ["", "ｶｰﾄ", "の配送日時を確認"]],
    ["ｶﾞｲﾄﾞﾗｲﾝの更新", "ガイド", ["", "ｶﾞｲﾄﾞ", "ﾗｲﾝの更新"]],
    ["ガイドラインの更新", "ｶﾞｲﾄﾞ", ["", "ガイド", "ラインの更新"]],
    [
      "ＡＢＣ株式会社 １２３",
      "abc 123",
      ["", "ＡＢＣ", "株式会社 ", "１２３", ""],
    ],
    ["ABC API 123", "ＡＢＣ １２３", ["", "ABC", " API ", "123", ""]],
    ["㍿テスト", "株式 会社", ["", "㍿", "テスト"]],
    ["株式会社テスト", "㍿", ["", "株式会社", "テスト"]],
    ["ΟΣ Αθήνα", "ΟΣ", ["", "ΟΣ", " Αθήνα"]],
  ])(
    "%j typed with %j puts each typed word at an odd place",
    (text, query, parts) => {
      expect(splitAtMatches(text, query)).toEqual(parts);
    },
  );
});

describe("matchExcerpt", () => {
  test("shows and highlights the description excerpt for a quoted phrase", () => {
    const query = '"color plate"';
    const task = {
      title: "Color choices",
      description: "Use the **color** plate.",
    };
    const excerpt = taskExcerpt(task, query);
    expect(excerpt).toBe("Use the color plate.");
    expect(
      taskExcerpt({ ...task, title: "Check the color plate" }, query),
    ).toBeNull();
    expect(splitAtMatches(excerpt ?? "", query)).toEqual([
      "Use the ",
      "color plate",
      ".",
    ]);
  });

  test("ignores OR and excluded terms and keeps quoted phrases whole in excerpts and marks", () => {
    const orComment = `For this release, ${"some details. ".repeat(10)}Use cobalt.`;
    const orExcerpt = matchExcerpt(orComment, "violet OR cobalt");
    expect(orExcerpt).toContain("Use cobalt.");
    expect(orExcerpt).not.toContain("For this release");
    expect(
      splitAtMatches("For this release, Use cobalt.", "violet OR cobalt"),
    ).toEqual(["For this release, Use ", "cobalt", "."]);
    expect(splitAtMatches("For foo and bar", '"foo"OR bar')).toEqual([
      "For ",
      "foo",
      " and ",
      "bar",
      "",
    ]);
    expect(splitAtMatches("For abc and def", '"abc" OR"def"')).toEqual([
      "For ",
      "abc",
      " and ",
      "def",
      "",
    ]);

    const phraseComment = `Release notes. ${"some details. ".repeat(10)}Open the **release** window.`;
    const phraseExcerpt = matchExcerpt(phraseComment, '"release window"');
    expect(phraseExcerpt).toContain("Open the release window.");
    expect(phraseExcerpt).not.toContain("Release notes");
    expect(
      splitAtMatches(
        "Release notes. Open the release window.",
        '"release window"',
      ),
    ).toEqual(["Release notes. Open the ", "release window", "."]);

    expect(
      splitAtMatches(
        "Violet and old window, use cobalt.",
        'cobalt -violet -"old window"',
      ),
    ).toEqual(["Violet and old window, use ", "cobalt", "."]);
    expect(splitAtMatches("Anything here", "-foo")).toEqual(["Anything here"]);
    expect(matchExcerpt("Anything here", "-foo")).toBeNull();

    const long = "release window ".repeat(6).trim();
    expect(
      matchExcerpt(`${"notes ".repeat(20)}${long} after`, `"${long}"`),
    ).toContain(long);
    expect(matchExcerpt(`${"notes ".repeat(20)}Ａカ\u3099`, "Ａカ")).toContain(
      "Ａカ",
    );
    expect(splitAtMatches("cobalts or cobalt", "violet OR cobalt")).toEqual([
      "cobalts or ",
      "cobalt",
      "",
    ]);
    const afterLink = `See [the docs](https://example.test/cobalt). ${"some details. ".repeat(45)}Use cobalt now.`;
    expect(matchExcerpt(afterLink, "cobalt")).toContain("Use cobalt now.");
  });

  test("returns null when the description does not match", () => {
    expect(matchExcerpt("Nothing here", "ferrocyan")).toBeNull();
    expect(matchExcerpt("", "ferrocyan")).toBeNull();
  });

  test("strips Markdown signs before matching and keeps underscores inside words", () => {
    expect(
      matchExcerpt(
        "## Setup\n\n- [x] Use **ferrocyan** with `sync_token` and [docs](https://example.test/x).",
        "ferrocyan",
      ),
    ).toBe("Setup Use ferrocyan with sync_token and docs.");
  });

  test("cuts around a match at the start without a leading ellipsis", () => {
    const text = `ferrocyan ${"alpha ".repeat(25)}tail`;
    const cut = matchExcerpt(text, "ferrocyan", 40);
    expect(cut).not.toBeNull();
    expect(cut?.startsWith("ferrocyan")).toBe(true);
    expect(cut?.endsWith("…")).toBe(true);
  });

  test("cuts around a match at the end without a trailing ellipsis", () => {
    const text = `${"alpha ".repeat(25)}ferrocyan`;
    const cut = matchExcerpt(text, "ferrocyan", 40);
    expect(cut).not.toBeNull();
    expect(cut?.startsWith("…")).toBe(true);
    expect(cut?.endsWith("ferrocyan")).toBe(true);
  });

  test("cuts around the first of several matches", () => {
    const text = `${"a".repeat(30)}first ferrocyan ${"b".repeat(120)}second ferrocyan`;
    const cut = matchExcerpt(text, "ferrocyan", 45);
    expect(cut).not.toBeNull();
    expect(cut).toContain("first ferrocyan");
    expect(cut).not.toContain("second ferrocyan");
    expect(cut?.startsWith("…")).toBe(true);
    expect(cut?.endsWith("…")).toBe(true);
  });

  test("cuts around Japanese text with NFKC width equivalence", () => {
    const text = `${"あ".repeat(40)}カートの配送日時を確認${"い".repeat(40)}`;
    const cut = matchExcerpt(text, "ｶｰﾄ", 24);
    expect(cut).not.toBeNull();
    expect(cut).toContain("カート");
    expect(cut?.startsWith("…")).toBe(true);
    expect(cut?.endsWith("…")).toBe(true);
  });

  test("keeps letters outside the basic plane intact without lone surrogates", () => {
    const text = `${"𐐷".repeat(30)}𠮷野家${"𐐷".repeat(30)}`;
    const cut = matchExcerpt(text, "𠮷野", 20);
    expect(cut).not.toBeNull();
    expect(cut).toContain("𠮷野");
    const stripped = cut?.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "") ?? "";
    expect(stripped).not.toMatch(/[\uD800-\uDFFF]/);
  });

  test("returns null when the match is only inside a link address", () => {
    expect(
      matchExcerpt(
        "See [the docs](https://example.test/ferrocyan).",
        "ferrocyan",
      ),
    ).toBeNull();
  });

  test("handles 100,000 characters of empty lines, open brackets, and rules within a bounded window", () => {
    const chunk = "\n\n\n[[[[[[[\n- - - - - -\n";
    const filler = chunk
      .repeat(Math.ceil(100_000 / chunk.length))
      .slice(0, 99_983);
    const text = `${filler}end **ferrocyan**`;
    expect(text.length).toBeGreaterThanOrEqual(100_000);
    const win = excerptWindow(text, "ferrocyan");
    expect(win).not.toBeNull();
    expect(win?.cutStart).toBe(true);
    expect(win?.cutEnd).toBe(false);
    expect([...(win?.text ?? "")].length).toBeLessThanOrEqual(900);
    const cut = matchExcerpt(text, "ferrocyan");
    expect(cut).not.toBeNull();
    expect(cut?.startsWith("…")).toBe(true);
    expect(cut?.endsWith("end ferrocyan")).toBe(true);
    expect(cut).not.toContain("**");
    expect(cut).not.toContain("- - -");
    expect(matchExcerpt(`${"\n".repeat(400)}ferrocyan`, "ferrocyan")).toBe(
      "…ferrocyan",
    );
  });
});

describe("peopleCommands", () => {
  const actor = (
    id: string,
    kind: "human" | "agent",
    displayName: string,
    handle: string,
    deactivatedAt: string | null = null,
  ) => ({
    id: id as ActorId,
    kind,
    displayName,
    handle: handle as Handle,
    deactivatedAt,
  });

  const actors = [
    actor(
      "00000000-0000-4000-8000-000000000001",
      "human",
      "Ada Lovelace",
      "ada",
    ),
    actor(
      "00000000-0000-4000-8000-000000000002",
      "human",
      "Kenji Mori",
      "kmori",
      "2026-01-01T00:00:00.000Z",
    ),
    actor("00000000-0000-4000-8000-000000000003", "agent", "Koda", "koda-bot"),
    actor(
      "00000000-0000-4000-8000-000000000004",
      "agent",
      "Haru",
      "haru-bot",
      "2026-01-01T00:00:00.000Z",
    ),
    actor(
      "00000000-0000-4000-8000-000000000005",
      "human",
      "Ada Lovelace",
      "ada2",
    ),
  ];

  const opened: string[] = [];
  const jump = (id: string, label: string, href: string) => ({
    id,
    label,
    icon: null,
    run: () => void opened.push(href),
  });

  test("builds activity and agent page commands globally, marks suspended actors, and matches handles", () => {
    const commands = peopleCommands(actors, undefined, jump);
    expect(commands.map(({ label }) => label)).toEqual([
      "Activity of Ada Lovelace @ada",
      "Activity of Kenji Mori (suspended)",
      "Tasks of Koda",
      "Tasks of Haru (suspended)",
      "Activity of Ada Lovelace @ada2",
    ]);

    const group = [{ label: "People and agents", commands }];
    const byHandle = matchingCommands(group, "kmori")[0]?.commands ?? [];
    expect(byHandle.map(({ label }) => label)).toEqual([
      "Activity of Kenji Mori (suspended)",
    ]);
    opened.length = 0;
    byHandle[0]?.run();
    expect(opened).toEqual([
      "/activity?actor=00000000-0000-4000-8000-000000000002&teams=all",
    ]);

    const agentByHandle =
      matchingCommands(group, "@haru-bot")[0]?.commands ?? [];
    expect(agentByHandle.map(({ label }) => label)).toEqual([
      "Tasks of Haru (suspended)",
    ]);
    opened.length = 0;
    agentByHandle[0]?.run();
    expect(opened).toEqual([
      "/agents?agent=00000000-0000-4000-8000-000000000004",
    ]);
  });

  test("keeps the team holder filter alongside the global page choice on a team page", () => {
    const team = {
      id: "00000000-0000-4000-8000-000000000010" as ProjectId,
      key: "ENG" as ProjectKey,
      name: "Engineering",
    };
    const commands = peopleCommands(actors.slice(1, 3), team, jump);
    expect(commands.map(({ label }) => label)).toEqual([
      "Tasks of Kenji Mori (suspended) in Engineering",
      "Activity of Kenji Mori (suspended)",
      "Tasks of Koda in Engineering",
      "Tasks of Koda",
    ]);
    opened.length = 0;
    commands[0]?.run();
    commands[1]?.run();
    commands[2]?.run();
    commands[3]?.run();
    expect(opened).toEqual([
      "/teams/ENG?holder=00000000-0000-4000-8000-000000000002&view=list",
      "/activity?actor=00000000-0000-4000-8000-000000000002&teams=all",
      "/teams/ENG?holder=00000000-0000-4000-8000-000000000003&view=list",
      "/agents?agent=00000000-0000-4000-8000-000000000003",
    ]);

    const offTeam = peopleCommands(actors.slice(1, 2), team, jump, false);
    expect(offTeam.map(({ label }) => label)).toEqual([
      "Activity of Kenji Mori (suspended)",
      "Tasks of Kenji Mori (suspended) in Engineering",
    ]);
  });
});

describe("earlierTeamTaskRef", () => {
  const key = "ENG" as ProjectKey;

  test("returns the uppercase identifier only when it belongs to this team", () => {
    expect(earlierTeamTaskRef(key, "ENG-42")).toBe("ENG-42");
    expect(earlierTeamTaskRef(key, "  eng-42  ")).toBe("ENG-42");
    expect(earlierTeamTaskRef(key, "OPS-7")).toBeUndefined();
    expect(earlierTeamTaskRef(key, "ENG-0")).toBeUndefined();
    expect(earlierTeamTaskRef(key, "not a ref")).toBeUndefined();
    expect(earlierTeamTaskRef(key, undefined)).toBeUndefined();
  });
});
