import { DOMParser, type Node, Slice } from "prosemirror-model";
import type { EditorState, Transaction } from "prosemirror-state";
import {
  parseMarkdown,
  parsePastedMarkdown,
  serializeMarkdown,
} from "./format.ts";
import { isBareUrl, pastedTaskIdentifier, safeHref } from "./links.ts";
import { marks, nodes, schema } from "./schema.ts";
import { taskLinkText } from "./suggest.ts";

export type PasteContext = { origin: string; projectKeys: readonly string[] };

const richTags =
  "h1,h2,h3,h4,h5,h6,ul,ol,a[href],strong,b,em,i,s,del,strike,code,pre,table,blockquote,hr";

function richClipboard(html: string): Node | null {
  if (!html) return null;
  const template = document.createElement("template");
  template.innerHTML = html;
  const { content } = template;
  for (const element of content.querySelectorAll("script,style,svg,math"))
    element.remove();
  for (const image of content.querySelectorAll("img")) {
    const href = image.closest("a[href]")?.getAttribute("href");
    image.replaceWith(href && safeHref(href) ? image.alt || href : "");
  }
  for (const lineBreak of content.querySelectorAll("pre br"))
    lineBreak.replaceWith("\n");
  if (
    !content.querySelector(richTags) &&
    content.querySelectorAll("p").length < 2
  )
    return null;
  for (const element of content.querySelectorAll("*")) {
    const language = element.matches("pre")
      ? /(?:^|\s)language-([^\s`]+)(?=\s|$)/.exec(
          element.querySelector("code")?.className ?? "",
        )?.[1]
      : undefined;
    for (const { name } of Array.from(element.attributes)) {
      if (name !== "href" && name !== "title" && name !== "start")
        element.removeAttribute(name);
    }
    if (
      element.matches("ol[start]") &&
      !/^\d{1,9}$/.test(element.getAttribute("start") ?? "")
    )
      element.removeAttribute("start");
    if (language) element.setAttribute("data-params", language);
  }
  const parsed = DOMParser.fromSchema(schema).parse(content);
  const markdown = serializeMarkdown(parsed);
  return markdown ? parseMarkdown(markdown) : null;
}

export function pasteText(
  state: EditorState,
  text: string,
  { origin, projectKeys }: PasteContext,
  html = "",
): Transaction | null {
  const { selection } = state;
  if (selection.$from.parent.type.spec.code) return null;
  const identifier = pastedTaskIdentifier(text, origin, projectKeys);
  if (identifier !== null) {
    return state.tr
      .replaceSelection(new Slice(taskLinkText(identifier, origin), 0, 0))
      .scrollIntoView();
  }
  const url = text.trim();
  if (!selection.empty && isBareUrl(url) && safeHref(url)) {
    return state.tr.addMark(
      selection.from,
      selection.to,
      marks.link.create({ href: url }),
    );
  }
  const pasted =
    richClipboard(html) ?? (text ? parsePastedMarkdown(text) : null);
  if (pasted === null) return null;
  const open =
    pasted.childCount === 1 && pasted.firstChild?.type === nodes.paragraph
      ? 1
      : 0;
  return state.tr
    .replaceSelection(new Slice(pasted.content, open, open))
    .scrollIntoView();
}
