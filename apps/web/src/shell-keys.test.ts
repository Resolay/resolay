import { TaskIdentifier } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  goToChordOf,
  type KeyPress,
  type ShellKey,
  shellKeyOf,
} from "./shell-keys.ts";
import { shortcutEntries } from "./ui/shortcut-help.tsx";
import { taskBranch } from "./ui/task-copy.ts";

function press(key: string, modifiers: Partial<KeyPress> = {}): KeyPress {
  return {
    key,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    repeat: false,
    target: null,
    defaultPrevented: false,
    isComposing: false,
    keyCode: 0,
    ...modifiers,
  };
}

function inside(selector: string): EventTarget {
  return Object.assign(new EventTarget(), {
    closest: (selectors: string) =>
      selectors.split(",").some((each) => each.trim() === selector) ? {} : null,
  });
}

const on = () => true;
const off = () => false;

describe("shellKeyOf", () => {
  test.each<[string, Partial<KeyPress>, ShellKey]>([
    ["k", { ctrlKey: true }, "commandMenu"],
    ["k", { metaKey: true }, "commandMenu"],
    ["K", { ctrlKey: true }, "commandMenu"],
    ["c", {}, "createTask"],
    ["C", {}, "createTask"],
    ["s", {}, "status"],
    ["p", {}, "priority"],
    ["a", {}, "assignee"],
    ["l", {}, "labels"],
    ["d", {}, "delegate"],
    ["I", {}, "take"],
    ["x", {}, "select"],
    [" ", {}, "peek"],
    ["?", {}, "shortcutHelp"],
    ["?", { shiftKey: true }, "shortcutHelp"],
  ])("%s with %o opens %s", (key, modifiers, action) => {
    expect(shellKeyOf(press(key, modifiers), on)).toBe(action);
  });

  test.each<[string, Partial<KeyPress>]>([
    ["c", { defaultPrevented: true }],
    ["k", { ctrlKey: true, defaultPrevented: true }],
    ["c", { isComposing: true }],
    ["c", { keyCode: 229 }],
    ["k", { ctrlKey: true, isComposing: true }],
    ["c", { repeat: true }],
    ["k", { ctrlKey: true, repeat: true }],
    ["C", { shiftKey: true }],
    ["c", { altKey: true }],
    ["c", { ctrlKey: true }],
    ["k", { ctrlKey: true, shiftKey: true }],
    ["k", { ctrlKey: true, altKey: true }],
    ["k", { ctrlKey: true, metaKey: true }],
    ["k", {}],
    [" ", { repeat: true }],
    [" ", { shiftKey: true }],
    [" ", { ctrlKey: true }],
    [" ", { keyCode: 229 }],
    ["?", { repeat: true }],
    ["?", { altKey: true }],
    ["?", { ctrlKey: true }],
    ["?", { metaKey: true }],
    ["?", { isComposing: true }],
    ["?", { keyCode: 229 }],
  ])("%s with %o is left to the page and the browser", (key, modifiers) => {
    expect(shellKeyOf(press(key, modifiers), on)).toBeNull();
  });

  test.each([
    "input",
    "textarea",
    "select",
    '[contenteditable="true"]',
    '[role="menu"]',
    '[role="dialog"]',
    '[role="toolbar"]',
    "[data-link-popover]",
  ])("keys typed inside %s belong to that control", (selector) => {
    const target = inside(selector);
    expect(shellKeyOf(press("c", { target }), on)).toBeNull();
    expect(shellKeyOf(press("k", { ctrlKey: true, target }), on)).toBeNull();
    expect(shellKeyOf(press("?", { shiftKey: true, target }), on)).toBeNull();
  });

  test("with single-key shortcuts off, C, Space and ? do nothing and Ctrl+K still opens the command menu", () => {
    expect(shellKeyOf(press("c"), off)).toBeNull();
    expect(shellKeyOf(press(" "), off)).toBeNull();
    expect(shellKeyOf(press("?", { shiftKey: true }), off)).toBeNull();
    expect(shellKeyOf(press("k", { ctrlKey: true }), off)).toBe("commandMenu");
  });

  test.each([
    ["D", { shiftKey: true }, "due"],
    ["m", {}, "comment"],
    ["P", { shiftKey: true }, "project"],
    ["V", { shiftKey: true }, "display"],
  ] as const)(
    "%s with %o opens %s only when single-key shortcuts apply",
    (key, modifiers, action) => {
      expect(shellKeyOf(press(key, modifiers), on)).toBe(action);
      expect(shellKeyOf(press(key, modifiers), off)).toBeNull();
      for (const blocked of [
        { repeat: true },
        { isComposing: true },
        { keyCode: 229 },
        { defaultPrevented: true },
        { altKey: true },
        { ctrlKey: true },
        { metaKey: true },
        { target: inside("input") },
        { target: inside('[role="menu"]') },
        { target: inside('[role="dialog"]') },
      ]) {
        expect(
          shellKeyOf(press(key, { ...modifiers, ...blocked }), on),
        ).toBeNull();
      }
    },
  );

  test.each([
    [".", false, "copyIdentifier"],
    [",", true, "copyLink"],
    ["<", true, "copyLink"],
    [".", true, "copyBranch"],
    [">", true, "copyBranch"],
    ["M", true, "move"],
    ["b", false, "layout"],
  ] as const)(
    "%s with Mod and Shift=%s opens %s outside editors",
    (key, shiftKey, action) => {
      for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
        const event = press(key, { ...modifier, shiftKey });
        expect(shellKeyOf(event, off)).toBe(action);
        for (const target of [
          inside("input"),
          inside('[contenteditable="true"]'),
        ])
          expect(shellKeyOf({ ...event, target }, on)).toBeNull();
      }
      expect(
        shellKeyOf(press(key, { ctrlKey: true, metaKey: true, shiftKey }), on),
      ).toBeNull();
    },
  );

  test.each([
    ["US", "<", ">", "copyLink", "copyBranch"],
    ["Japanese", "<", ">", "copyLink", "copyBranch"],
    ["German", ";", ":", "copyLink", "copyBranch"],
    ["Russian", "Б", "Ю", null, null],
  ] as const)(
    "shifted copy shortcuts on a %s keyboard",
    (_layout, comma, period, link, branch) => {
      for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
        const modifiers = { ...mod, shiftKey: true };
        expect(
          shellKeyOf({ ...press(comma, modifiers), code: "Comma" }, off),
        ).toBe(link);
        expect(
          shellKeyOf({ ...press(period, modifiers), code: "Period" }, off),
        ).toBe(branch);
      }
    },
  );

  test("every shell-keys entry in shortcutEntries matches shellKeyOf", () => {
    const entries = shortcutEntries.filter((entry) => entry.shellKey);
    const keyPressFor = (keys: string): KeyPress => {
      const parts = keys.split("+");
      const token = parts.at(-1) ?? "";
      const key = token === "Space" ? " " : token.toLowerCase();
      return press(key, {
        ctrlKey: parts.includes("Mod"),
        altKey: parts.includes("Alt"),
        shiftKey: parts.includes("Shift") || token === "?",
      });
    };
    const seen = new Set<ShellKey>();
    for (const entry of entries) {
      const event = keyPressFor(entry.keys);
      expect(shellKeyOf(event, on)).toBe(entry.shellKey);
      expect(shellKeyOf(event, off)).toBe(
        entry.singleKey ? null : entry.shellKey,
      );
      if (entry.shellKey) seen.add(entry.shellKey);
    }
    expect(seen).toEqual(
      new Set<ShellKey>([
        "commandMenu",
        "createTask",
        "shortcutHelp",
        "peek",
        "select",
        "status",
        "priority",
        "assignee",
        "labels",
        "delegate",
        "take",
        "due",
        "comment",
        "copyIdentifier",
        "copyLink",
        "copyBranch",
        "display",
        "layout",
        "move",
        "project",
      ]),
    );
  });
});

test("branch names keep the task identifier and a short ASCII suffix without other task numbers", () => {
  const identifier = TaskIdentifier.parse("ENG-12");
  expect(taskBranch({ identifier, title: "Follow up on WEB-44" })).toBe(
    "eng-12-follow-up-on-web",
  );
  expect(taskBranch({ identifier, title: "日本語の題名" })).toBe("eng-12");
  const long = taskBranch({ identifier, title: "A ".repeat(80) });
  expect(long).toHaveLength(60);
  expect(long).toMatch(/^eng-12(?:-a)+$/);
});

describe("goToChordOf", () => {
  test.each([
    ["i", "inbox"],
    ["m", "myTasks"],
    ["a", "active"],
    ["b", "backlog"],
    ["p", "projects"],
    ["s", "settings"],
  ] as const)("G then %s goes to %s", (key, destination) => {
    const started = goToChordOf(press("g"), null, 100, on, true);
    expect(started).toEqual({
      kind: "started",
      state: 1100,
    });
    expect(goToChordOf(press(key), started.state, 1099, on, true)).toEqual({
      kind: "completed",
      state: null,
      destination,
    });
  });

  test("expires at one second and leaves later letters with their usual meaning", () => {
    const started = goToChordOf(press("g"), null, 0, on, true);
    expect(goToChordOf(press("i"), started.state, 1000, on, true)).toEqual({
      kind: "ignored",
      state: null,
    });
    expect(shellKeyOf(press("i"), on)).toBe("take");
  });

  test.each(["c", "Escape"])(
    "G then %s ends without its usual action",
    (key) => {
      const started = goToChordOf(press("g"), null, 0, on, true);
      expect(goToChordOf(press(key), started.state, 1, on, true)).toEqual({
        kind: "completed",
        state: null,
        destination: null,
      });
    },
  );

  test.each(["a", "b"])("G then %s ends without a team", (key) => {
    const started = goToChordOf(press("g"), null, 0, on, false);
    expect(goToChordOf(press(key), started.state, 1, on, false)).toEqual({
      kind: "completed",
      state: null,
      destination: null,
    });
  });

  test("consumes only the second key and later keys keep their usual meaning", () => {
    const started = goToChordOf(press("g"), null, 0, on, true);
    const completed = goToChordOf(press("i"), started.state, 1, on, true);
    expect(completed.kind).toBe("completed");
    expect(shellKeyOf(press("i"), on)).toBe("take");
    expect(goToChordOf(press("c"), null, 2, on, true)).toEqual({
      kind: "ignored",
      state: null,
    });
    expect(shellKeyOf(press("c"), on)).toBe("createTask");
  });

  test("a held G keeps the first deadline and does not start another chord", () => {
    const started = goToChordOf(press("g"), null, 100, on, true);
    const repeated = goToChordOf(
      press("g", { repeat: true }),
      started.state,
      600,
      on,
      true,
    );
    expect(repeated).toEqual({ kind: "ignored", state: started.state });
    expect(
      goToChordOf(press("i"), repeated.state, 700, on, true),
    ).toMatchObject({ kind: "completed", destination: "inbox" });
  });

  test.each([
    ["input", { target: inside("input") }],
    ["shift", { shiftKey: true }],
    ["alt", { altKey: true }],
    ["control", { ctrlKey: true }],
    ["command", { metaKey: true }],
    ["composition", { isComposing: true }],
    ["composition key code", { keyCode: 229 }],
    ["menu", { target: inside('[role="menu"]') }],
    ["dialog", { target: inside('[role="dialog"]') }],
  ] as [string, Partial<KeyPress>][])(
    "G does not start in %s",
    (_name, blocked) => {
      expect(goToChordOf(press("g", blocked), null, 0, on, true)).toEqual({
        kind: "ignored",
        state: null,
      });
    },
  );

  test("single-key shortcuts off prevents G from starting and cancels a pending chord", () => {
    expect(goToChordOf(press("g"), null, 0, off, true)).toEqual({
      kind: "ignored",
      state: null,
    });
    const started = goToChordOf(press("g"), null, 0, on, true);
    expect(goToChordOf(press("i"), started.state, 1, off, true)).toEqual({
      kind: "ignored",
      state: null,
    });
  });

  test.each([
    ["input", { target: inside("input") }, on],
    ["modifier", { shiftKey: true }, on],
    ["composition", { isComposing: true }, on],
    ["menu", { target: inside('[role="menu"]') }, on],
    ["dialog", { target: inside('[role="dialog"]') }, on],
    ["disabled shortcuts", {}, off],
  ] as [string, Partial<KeyPress>, () => boolean][])(
    "a second key in %s cancels the chord without a destination",
    (_name, blocked, singleKeys) => {
      const started = goToChordOf(press("g"), null, 0, on, true);
      expect(
        goToChordOf(press("i", blocked), started.state, 1, singleKeys, true),
      ).toEqual({ kind: "ignored", state: null });
    },
  );

  test("the help list keeps all six page shortcuts under one heading", () => {
    const entries = shortcutEntries.filter((entry) =>
      entry.keys.startsWith("G "),
    );
    expect(
      entries.map(({ keys, action, singleKey }) => [keys, action, singleKey]),
    ).toEqual([
      ["G I", "Go to Inbox", true],
      ["G M", "Go to My tasks", true],
      ["G A", "Go to Active", true],
      ["G B", "Go to Backlog", true],
      ["G P", "Go to Projects", true],
      ["G S", "Go to Settings", true],
    ]);
    expect(new Set(entries.map(({ group }) => group)).size).toBe(1);
  });
});
