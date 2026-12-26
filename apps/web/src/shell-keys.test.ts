import { describe, expect, test } from "vitest";
import { type KeyPress, type ShellKey, shellKeyOf } from "./shell-keys.ts";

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
    ["I", {}, "take"],
    ["x", {}, "select"],
    [" ", {}, "peek"],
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
    ["c", { shiftKey: true }],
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
  });

  test("with single-key shortcuts off, C and Space do nothing and Ctrl+K still opens the command menu", () => {
    expect(shellKeyOf(press("c"), off)).toBeNull();
    expect(shellKeyOf(press(" "), off)).toBeNull();
    expect(shellKeyOf(press("k", { ctrlKey: true }), off)).toBe("commandMenu");
  });
});
