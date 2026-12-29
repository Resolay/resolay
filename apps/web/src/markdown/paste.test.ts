import { EditorState, TextSelection } from "prosemirror-state";
import { describe, expect, test } from "vitest";
import { parseMarkdown, serializeMarkdown } from "./format.ts";
import { pasteText } from "./paste.ts";
import { nodes } from "./schema.ts";

const context = {
  origin: "https://resolay.example.test",
  projectKeys: ["ENG"],
};

function paste(
  before: string,
  text: string,
  select?: { from: number; to: number },
  html?: string,
): string {
  let state = EditorState.create({ doc: parseMarkdown(before) });
  state = state.apply(
    state.tr.setSelection(
      select === undefined
        ? TextSelection.atEnd(state.doc)
        : TextSelection.create(state.doc, select.from, select.to),
    ),
  );
  if (select === undefined && before.endsWith(" ")) {
    state = state.apply(state.tr.insertText(" "));
  }
  const tr = pasteText(state, text, context, html);
  const doc = tr?.doc ?? state.doc;
  const markdown = serializeMarkdown(doc);
  expect(parseMarkdown(markdown).toJSON()).toEqual(doc.toJSON());
  return markdown;
}

describe("pasting", () => {
  test("a task identifier of this instance makes a link to the task", () => {
    expect(paste("See ", "ENG-12")).toBe(
      "See [ENG-12](https://resolay.example.test/tasks/ENG-12)",
    );
  });

  test("HTML does not take priority over task identifiers", () => {
    expect(paste("", "ENG-12", undefined, "<strong>ENG-12</strong>")).toBe(
      "[ENG-12](https://resolay.example.test/tasks/ENG-12)",
    );
  });

  test("a task URL of this instance makes the same link", () => {
    expect(
      paste(
        "See ",
        "https://resolay.example.test/tasks/ENG-12",
        undefined,
        "<a href='/other'>Other</a>",
      ),
    ).toBe("See [ENG-12](https://resolay.example.test/tasks/ENG-12)");
  });

  test("an identifier of a project key this instance lacks stays text", () => {
    expect(paste("See ", "OPS-12")).toBe("See OPS-12");
  });

  test("a task URL of another host stays a plain link", () => {
    expect(paste("See ", "https://other.example.test/tasks/ENG-12")).toBe(
      "See <https://other.example.test/tasks/ENG-12>",
    );
  });

  test("Markdown converts to rich text", () => {
    expect(paste("", "# Title\n\n- **one**\n- [ ] two")).toBe(
      "# Title\n\n- **one**\n- [ ] two",
    );
  });

  test("terminal output keeps line breaks in Japanese and English", () => {
    expect(
      paste("", "接続に失敗しました\nError at @scope/package\nRetrying"),
    ).toBe("接続に失敗しました\\\nError at @scope/package\\\nRetrying");
  });

  test.each([
    ["@scope/package", []],
    ["@scope/2fa", []],
    ["@ada/@bob", ["ada", "bob"]],
    ["@ada/ ", ["ada"]],
  ])("pasting %j finds mentions %j through a round trip", (text, expected) => {
    const doc = pasteText(
      EditorState.create({ doc: parseMarkdown("") }),
      text,
      context,
    )?.doc;
    const handles: string[] = [];
    doc?.descendants((node) => {
      if (node.type === nodes.mention) handles.push(node.attrs.handle);
    });
    expect(handles).toEqual(expected);
    expect(paste("", text)).toBe(text.trimEnd());
  });

  test("indented Markdown keeps its code indentation", () => {
    expect(paste("", "    Started\n      retrying")).toBe(
      "```\nStarted\n  retrying\n```",
    );
  });

  test("inline Markdown joins the paragraph it lands in", () => {
    expect(paste("Start ", "*middle* end")).toBe("Start *middle* end");
  });

  test("a URL over selected text links that text", () => {
    expect(
      paste(
        "read the docs",
        "https://example.test/docs",
        { from: 10, to: 14 },
        "<b>Address</b>",
      ),
    ).toBe("read the [docs](https://example.test/docs)");
  });

  test("raw HTML pastes as text", () => {
    expect(paste("", "<img src=x onerror=alert(1)>")).toBe(
      "<img src=x onerror=alert(1)>",
    );
  });
});
