import { EditorState, TextSelection } from "prosemirror-state";
import { describe, expect, test } from "vitest";
import { parseMarkdown, serializeMarkdown } from "./format.ts";
import { pasteText } from "./paste.ts";

const context = {
  origin: "https://resolay.example.test",
  projectKeys: ["ENG"],
};

function paste(
  before: string,
  text: string,
  select?: { from: number; to: number },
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
  const tr = pasteText(state, text, context);
  return serializeMarkdown(tr === null ? state.doc : state.apply(tr).doc);
}

describe("pasting", () => {
  test("a task identifier of this instance makes a link to the task", () => {
    expect(paste("See ", "ENG-12")).toBe(
      "See [ENG-12](https://resolay.example.test/tasks/ENG-12)",
    );
  });

  test("a task URL of this instance makes the same link", () => {
    expect(paste("See ", "https://resolay.example.test/tasks/ENG-12")).toBe(
      "See [ENG-12](https://resolay.example.test/tasks/ENG-12)",
    );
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

  test("inline Markdown joins the paragraph it lands in", () => {
    expect(paste("Start ", "*middle* end")).toBe("Start *middle* end");
  });

  test("a URL over selected text links that text", () => {
    expect(
      paste("read the docs", "https://example.test/docs", { from: 10, to: 14 }),
    ).toBe("read the [docs](https://example.test/docs)");
  });

  test("raw HTML pastes as text", () => {
    expect(paste("", "<img src=x onerror=alert(1)>")).toBe(
      "<img src=x onerror=alert(1)>",
    );
  });
});
