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
  const task = "[ENG-12](https://resolay.example.test/tasks/ENG-12)";
  const taskUrl = "https://resolay.example.test/tasks/ENG-12";
  const elsewhere = "https://other.example.test/tasks/ENG-12";
  const list = "# Title\n\n- **one**\n- [ ] two";
  const docs = "https://example.test/docs";
  const image = "<img src=x onerror=alert(1)>";
  const word = { from: 10, to: 14 };

  test.each<[string, string, ...Parameters<typeof paste>]>([
    ["a task identifier links to the task", `See ${task}`, "See ", "ENG-12"],
    [
      "task identifiers over HTML",
      task,
      "",
      "ENG-12",
      undefined,
      "<strong>ENG-12</strong>",
    ],
    [
      "a task URL of this instance",
      `See ${task}`,
      "See ",
      taskUrl,
      undefined,
      "<a href='/other'>Other</a>",
    ],
    ["an unknown project key", "See OPS-12", "See ", "OPS-12"],
    ["a task URL of another host", `See <${elsewhere}>`, "See ", elsewhere],
    ["Markdown as rich text", list, "", list],
    [
      "terminal output in Japanese and English",
      "接続に失敗しました\\\nError at @scope/package\\\nRetrying",
      "",
      "接続に失敗しました\nError at @scope/package\nRetrying",
    ],
    [
      "indented Markdown as code",
      "```\nStarted\n  retrying\n```",
      "",
      "    Started\n      retrying",
    ],
    [
      "inline Markdown into a paragraph",
      "Start *middle* end",
      "Start ",
      "*middle* end",
    ],
    [
      "a URL over selected text",
      `read the [docs](${docs})`,
      "read the docs",
      docs,
      word,
      "<b>Address</b>",
    ],
    ["raw HTML as text", image, "", image],
  ])("pastes %s", (_, saved, ...input) => {
    expect(paste(...input)).toBe(saved);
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
});
